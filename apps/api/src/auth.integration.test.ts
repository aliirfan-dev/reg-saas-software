import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { hashPassword } from '@rag/security';
import { AuthenticationService } from './auth.js';
import { MembershipService, DevelopmentMailAdapter } from './memberships.js';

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

  it('does not issue a session using a password replaced during login', async () => {
    const id = crypto.randomUUID();
    const email = id + '@example.invalid';
    const oldPassword = 'Original login race password';
    await database.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      email,
      await hashPassword(oldPassword)
    ]);
    let login: ReturnType<typeof auth.login> | undefined;
    try {
      await database.withTransaction(async (client) => {
        const lock = await client.query(
          'SELECT pg_backend_pid() AS pid FROM users WHERE id=$1 FOR UPDATE',
          [id]
        );
        login = auth.login(email, oldPassword);
        await vi.waitFor(async () => {
          const waiting = await client.query(
            'SELECT 1 FROM pg_locks WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid))',
            [lock.rows[0]!.pid]
          );
          expect(waiting.rows.length).toBeGreaterThan(0);
        });
        await client.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
          await hashPassword('Replacement login race password'),
          id
        ]);
      });
      expect(await login).toBeNull();
      expect(
        (await database.query('SELECT 1 FROM sessions WHERE user_id=$1', [id])).rows
      ).toHaveLength(0);
    } finally {
      await login;
      await database.query('DELETE FROM sessions WHERE user_id=$1', [id]);
      await database.query('DELETE FROM users WHERE id=$1', [id]);
    }
  });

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
    const mail = new DevelopmentMailAdapter(),
      origin = 'https://app.example';
    await auth.requestPasswordReset('absent@example.invalid', mail, origin);
    expect(mail.outbox).toHaveLength(0);
    await auth.requestPasswordReset('owner@example.invalid', mail, origin);
    const token = mail.outbox[0]!.text.match(/#token=([\w-]+)/)![1];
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
