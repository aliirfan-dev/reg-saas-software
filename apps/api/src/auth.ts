import { actionLink, type MailAdapter } from './mail.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Database, ScopedClient } from '@rag/database';
import { EmailSchema } from '@rag/shared';
import {
  createSession,
  hashPassword,
  hashToken,
  type Session,
  verifyPassword
} from '@rag/security';

export type ApiPrincipal = {
  userId: string;
  isSuperAdmin: boolean;
  accountStatus: 'active' | 'suspended';
  memberships: Map<string, 'client_owner' | 'client_member'>;
};

export class AuthenticationService {
  constructor(private readonly database: Database) {}

  async login(emailInput: string, password: string): Promise<Session | null> {
    const email = EmailSchema.safeParse(emailInput);
    if (!email.success) return null;
    const result = await this.database.query<{
      id: string;
      password_hash: string;
      status: 'active' | 'suspended';
    }>('SELECT id, password_hash, status FROM users WHERE email = $1', [email.data]);
    const user = result.rows[0];
    if (!user || user.status !== 'active' || !(await verifyPassword(user.password_hash, password)))
      return null;
    // Serialize issuance with reset/revocation after the expensive password check.
    return this.database.withTransaction(async (client) => {
      const eligible = await client.query(
        "SELECT id FROM users WHERE id=$1 AND password_hash=$2 AND status='active' FOR UPDATE",
        [user.id, user.password_hash]
      );
      return eligible.rows.length ? this.issueSession(client, user.id) : null;
    });
  }

  async register(emailInput: string, password: string, workspace: string) {
    const email = EmailSchema.parse(emailInput);
    const passwordHash = await hashPassword(password);
    const tenantId = randomUUID();
    const userId = randomUUID();
    return this.database.withTenantScope({ tenantId, userId }, async (client) => {
      const inserted = await client.query(
        'INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3) ON CONFLICT(email) DO NOTHING RETURNING id',
        [userId, email, passwordHash]
      );
      if (!inserted.rows.length) return null;
      await client.query('INSERT INTO tenants(id,name,slug) VALUES($1,$2,$3)', [
        tenantId,
        workspace,
        'workspace-' + tenantId
      ]);
      await client.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES(app_tenant_id(),$1,'client_owner')",
        [userId]
      );
      return this.issueSession(client, userId);
    });
  }

  private issueSession(client: ScopedClient, id: string) {
    return createSession(
      {
        create: (userId, tokenHash, expiresAt) =>
          client
            .query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
              userId,
              tokenHash,
              expiresAt
            ])
            .then(() => undefined),
        find: async () => null,
        revoke: (tokenHash) =>
          client
            .query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [tokenHash])
            .then(() => undefined)
      },
      id
    );
  }

  async logout(token: string): Promise<void> {
    await this.database.query(
      'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [hashToken(token)]
    );
  }

  async principal(token: string): Promise<ApiPrincipal | null> {
    const session = await this.database.query<{
      user_id: string;
      status: 'active' | 'suspended';
      is_super_admin: boolean;
    }>(
      `SELECT s.user_id, u.status, u.is_super_admin FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [hashToken(token)]
    );
    const user = session.rows[0];
    if (!user || user.status !== 'active') return null;
    const memberships = await this.database.withUserScope(user.user_id, (client) =>
      client.query<{ tenant_id: string; role: 'client_owner' | 'client_member' }>(
        "SELECT m.tenant_id, m.role FROM tenant_memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.user_id=$1 AND m.status='active' AND t.status NOT IN ('suspended','cancelled','deleting')",
        [user.user_id]
      )
    );
    return {
      userId: user.user_id,
      isSuperAdmin: user.is_super_admin,
      accountStatus: user.status,
      memberships: new Map(memberships.rows.map((row) => [row.tenant_id, row.role]))
    };
  }

  async requestPasswordReset(emailInput: string, mail: MailAdapter, origin: string): Promise<void> {
    const email = EmailSchema.safeParse(emailInput);
    if (!email.success) return;
    await this.database.withTransaction(async (client) => {
      const found = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE email=$1 AND status='active' FOR UPDATE",
        [email.data]
      );
      const user = found.rows[0];
      if (!user) return;
      const token = randomBytes(32).toString('base64url');
      await client.query(
        'UPDATE password_reset_tokens SET expires_at=now() WHERE user_id=$1 AND used_at IS NULL AND expires_at>now()',
        [user.id]
      );
      await client.query(
        "INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '30 minutes')",
        [user.id, hashToken(token)]
      );
      await mail.send({
        to: email.data,
        subject: 'Reset your password',
        text: [
          'Use this single-use link to reset your password within 30 minutes:',
          actionLink(origin, '/reset-password', token),
          'If you did not request this change, you can ignore this message.'
        ].join('\n\n')
      });
    });
  }

  async resetPassword(token: string, passwordHash: string): Promise<boolean> {
    return this.database.withTransaction(async (client) => {
      // Match issuance lock order and recheck eligibility at redemption.
      const active = await client.query(
        "SELECT u.id FROM users u JOIN password_reset_tokens t ON t.user_id=u.id WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>clock_timestamp() AND u.status='active' FOR UPDATE OF u",
        [hashToken(token)]
      );
      if (!active.rows.length) return false;
      const consumed = await client.query<{ user_id: string }>(
        `UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > clock_timestamp() RETURNING user_id`,
        [hashToken(token)]
      );
      const user = consumed.rows[0];
      if (!user) return false;
      await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
        passwordHash,
        user.user_id
      ]);
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [user.user_id]
      );
      return true;
    });
  }
}

export function cookieValue(header: string | undefined): string | null {
  const token = header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('session='));
  try {
    return token ? decodeURIComponent(token.slice('session='.length)) : null;
  } catch {
    return null;
  }
}
