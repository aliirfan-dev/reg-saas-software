import { randomBytes } from 'node:crypto';
import type { Database } from '@rag/database';
import { EmailSchema } from '@rag/shared';
import { createSession, hashToken, type Session, verifyPassword } from '@rag/security';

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
    return createSession(
      {
        create: (userId, tokenHash, expiresAt) =>
          this.database
            .query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
              userId,
              tokenHash,
              expiresAt
            ])
            .then(() => undefined),
        find: async () => null,
        revoke: (tokenHash) =>
          this.database
            .query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [tokenHash])
            .then(() => undefined)
      },
      user.id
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
        "SELECT tenant_id, role FROM tenant_memberships WHERE user_id = $1 AND status = 'active'",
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

  async requestPasswordReset(emailInput: string): Promise<string | null> {
    const email = EmailSchema.safeParse(emailInput);
    if (!email.success) return null;
    const result = await this.database.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1 AND status = $2',
      [email.data, 'active']
    );
    const user = result.rows[0];
    if (!user) return null;
    const token = randomBytes(32).toString('base64url');
    await this.database.query(
      "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '30 minutes')",
      [user.id, hashToken(token)]
    );
    return token;
  }

  async resetPassword(token: string, passwordHash: string): Promise<boolean> {
    return this.database.withTransaction(async (client) => {
      const consumed = await client.query<{ user_id: string }>(
        `UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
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
  return token ? decodeURIComponent(token.slice('session='.length)) : null;
}
