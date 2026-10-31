import type { Database } from '@rag/database';
import { EmailSchema, TenantRoleSchema } from '@rag/shared';
import { authorizeTenant, type AuthenticatedPrincipal } from '@rag/security';
import type { ApiPrincipal } from './auth.js';
import { hashPassword, hashToken } from '@rag/security';
import { randomBytes } from 'node:crypto';

export type MailMessage = { to: string; subject: string; text: string };
export interface MailAdapter {
  send(message: MailMessage): Promise<void>;
}
export class DevelopmentMailAdapter implements MailAdapter {
  readonly outbox: MailMessage[] = [];
  async send(message: MailMessage) {
    this.outbox.push(message);
  }
}

function actor(principal: ApiPrincipal): AuthenticatedPrincipal {
  return principal;
}

export class MembershipService {
  constructor(private readonly database: Database) {}

  async list(principal: ApiPrincipal, tenantId: string) {
    const access = authorizeTenant(actor(principal), tenantId);
    return this.database.withTenantScope(access, (client) =>
      client
        .query<{ user_id: string; email: string; role: string; status: string }>(
          'SELECT m.user_id, u.email, m.role, m.status FROM tenant_memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = app_tenant_id() ORDER BY u.email'
        )
        .then((result) => result.rows)
    );
  }

  async add(principal: ApiPrincipal, tenantId: string, emailInput: string, roleInput: string) {
    const access = authorizeTenant(actor(principal), tenantId, ['client_owner']);
    const email = EmailSchema.parse(emailInput);
    const role = TenantRoleSchema.parse(roleInput);
    return this.database.withTenantScope(access, async (client) => {
      const found = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
        email
      ]);
      let userId = found.rows[0]?.id;
      if (!userId) {
        userId = (
          await client.query<{ id: string }>(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
            [email, await hashPassword(`Invite-${crypto.randomUUID()}`)]
          )
        ).rows[0]!.id;
      }
      await client.query(
        'INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES (app_tenant_id(), $1, $2) ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role',
        [userId, role]
      );
    });
  }

  async updateRole(principal: ApiPrincipal, tenantId: string, userId: string, roleInput: string) {
    const access = authorizeTenant(actor(principal), tenantId, ['client_owner']);
    const role = TenantRoleSchema.parse(roleInput);
    return this.database.withTenantScope(access, (client) =>
      client
        .query(
          'UPDATE tenant_memberships SET role = $1 WHERE tenant_id = app_tenant_id() AND user_id = $2',
          [role, userId]
        )
        .then(() => undefined)
    );
  }

  async remove(principal: ApiPrincipal, tenantId: string, userId: string) {
    const access = authorizeTenant(actor(principal), tenantId, ['client_owner']);
    return this.database.withTenantScope(access, (client) =>
      client
        .query(
          'DELETE FROM tenant_memberships WHERE tenant_id = app_tenant_id() AND user_id = $1',
          [userId]
        )
        .then(() => undefined)
    );
  }

  async suspend(principal: ApiPrincipal, tenantId: string, userId: string) {
    const access = authorizeTenant(actor(principal), tenantId, ['client_owner']);
    return this.database.withTenantScope(access, async (client) => {
      await client.query(
        "UPDATE tenant_memberships SET status = 'suspended' WHERE tenant_id = app_tenant_id() AND user_id = $1",
        [userId]
      );
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_user_id, action, target_type, target_id) VALUES (app_tenant_id(), $1, 'membership.suspended', 'user', $2)",
        [principal.userId, userId]
      );
    });
  }

  async invite(
    principal: ApiPrincipal,
    tenantId: string,
    emailInput: string,
    roleInput: string,
    mail: MailAdapter
  ): Promise<void> {
    const access = authorizeTenant(actor(principal), tenantId, ['client_owner']);
    const email = EmailSchema.parse(emailInput);
    const role = TenantRoleSchema.parse(roleInput);
    const token = randomBytes(32).toString('base64url');
    await this.database.withTenantScope(access, async (client) => {
      await client.query(
        "INSERT INTO invitations (tenant_id, email, role, token_hash, expires_at, invited_by) VALUES (app_tenant_id(), $1, $2, $3, now() + interval '7 days', $4)",
        [email, role, hashToken(token), principal.userId]
      );
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_user_id, action, target_type) VALUES (app_tenant_id(), $1, 'membership.invited', 'invitation')",
        [principal.userId]
      );
    });
    await mail.send({ to: email, subject: 'You are invited', text: `Invitation token: ${token}` });
  }

  async acceptInvitation(token: string, password: string): Promise<boolean> {
    const result = await this.database.query<{ accepted: boolean }>(
      'SELECT accept_invitation($1, $2) AS accepted',
      [hashToken(token), await hashPassword(password)]
    );
    return result.rows[0]?.accepted === true;
  }
}
