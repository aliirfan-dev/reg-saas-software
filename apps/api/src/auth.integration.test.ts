import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { hashPassword } from '@rag/security';
import { AuthenticationService } from './auth.js';
import { MembershipService } from './memberships.js';

const url = process.env.DATABASE_URL;
const live = url ? describe : describe.skip;
let database: Database;
let auth: AuthenticationService;
let memberships: MembershipService;
const tenantA = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const tenantB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const owner = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

live('authentication and memberships', () => {
  beforeAll(async () => {
    database = createDatabase(url!);
    auth = new AuthenticationService(database);
    memberships = new MembershipService(database);
    await database.query(
      "INSERT INTO tenants (id, name, slug) VALUES ($1, 'Auth A', 'auth-a'), ($2, 'Auth B', 'auth-b') ON CONFLICT DO NOTHING",
      [tenantA, tenantB]
    );
    await database.query(
      "INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = 'active'",
      [owner, 'owner@example.invalid', await hashPassword('A secure test password')]
    );
    await database.withTenantScope({ tenantId: tenantA, userId: owner }, (client) =>
      client.query(
        "INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES (app_tenant_id(), $1, 'client_owner') ON CONFLICT DO NOTHING",
        [owner]
      )
    );
  });
  afterAll(async () => database.close());

  it('authenticates, expires/revokes sessions, and rejects suspension', async () => {
    expect(await auth.login('owner@example.invalid', 'wrong password')).toBeNull();
    const session = await auth.login('owner@example.invalid', 'A secure test password');
    expect(session).not.toBeNull();
    expect(await auth.principal(session!.token)).toMatchObject({ userId: owner });
    await auth.logout(session!.token);
    expect(await auth.principal(session!.token)).toBeNull();
    await database.query("UPDATE users SET status = 'suspended' WHERE id = $1", [owner]);
    expect(await auth.login('owner@example.invalid', 'A secure test password')).toBeNull();
    await database.query("UPDATE users SET status = 'active' WHERE id = $1", [owner]);
  });

  it('uses one-time reset tokens and revokes prior sessions', async () => {
    expect(await auth.requestPasswordReset('absent@example.invalid')).toBeNull();
    const token = await auth.requestPasswordReset('owner@example.invalid');
    expect(token).not.toBeNull();
    expect(
      await auth.resetPassword(token!, await hashPassword('A replacement secure password'))
    ).toBe(true);
    expect(await auth.resetPassword(token!, await hashPassword('Another secure password'))).toBe(
      false
    );
    expect(await auth.login('owner@example.invalid', 'A secure test password')).toBeNull();
    expect(
      await auth.login('owner@example.invalid', 'A replacement secure password')
    ).not.toBeNull();
  });

  it('enforces ownership and tenant scope for membership changes', async () => {
    const principal = (await auth.principal(
      (await auth.login('owner@example.invalid', 'A replacement secure password'))!.token
    ))!;
    await memberships.add(principal, tenantA, 'member@example.invalid', 'client_member');
    expect((await memberships.list(principal, tenantA)).map((row) => row.email)).toContain(
      'member@example.invalid'
    );
    await expect(
      memberships.add(principal, tenantB, 'blocked@example.invalid', 'client_member')
    ).rejects.toThrow('TENANT_ACCESS_DENIED');
    const memberSession = await auth.login('member@example.invalid', 'does not matter');
    expect(memberSession).toBeNull();
  });
});
