import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { createDatabase, type Database } from '@rag/database';
import { cleanupTenantExpiredMemories } from './memory-cleanup.js';

const url = process.env.DATABASE_URL;
const live = url ? describe : describe.skip;
live('persistent memory expiry cleanup', () => {
  let db: Database;
  const tenant = crypto.randomUUID();
  const otherTenant = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const otherOwner = crypto.randomUUID();

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.query(
      "INSERT INTO tenants(id,name,slug) VALUES($1,'Memory cleanup',$3),($2,'Other cleanup',$4)",
      [tenant, otherTenant, 'memory-cleanup-' + tenant, 'memory-cleanup-other-' + otherTenant]
    );
    await db.query(
      "INSERT INTO users(id,email,password_hash) VALUES($1,$2,'fixture'),($3,$4,'fixture')",
      [owner, owner + '@example.invalid', otherOwner, otherOwner + '@example.invalid']
    );
    for (const [tenantId, userId] of [
      [tenant, owner],
      [otherTenant, otherOwner]
    ] as const)
      await db.withTenantScope({ tenantId, userId }, (c) =>
        c.query(
          "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),app_user_id(),'client_owner','active')"
        )
      );
  });

  afterAll(async () => {
    await db.withTenantScope({ tenantId: otherTenant, userId: otherOwner }, async (c) => {
      await c.query(
        "DELETE FROM audit_logs WHERE action='memory.expired' AND target_type='agent_memory'"
      );
      await c.query('DELETE FROM agent_memories WHERE tenant_id=app_tenant_id()');
      await c.query('DELETE FROM tenant_memberships WHERE tenant_id=app_tenant_id()');
    });
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      await c.query(
        "DELETE FROM audit_logs WHERE action='memory.expired' AND target_type='agent_memory'"
      );
      await c.query('DELETE FROM agent_memories WHERE tenant_id=app_tenant_id()');
      await c.query('DELETE FROM tenant_memberships WHERE tenant_id=app_tenant_id()');
    });
    await db.query('DELETE FROM tenants WHERE id=ANY($1::uuid[])', [[tenant, otherTenant]]);
    await db.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[owner, otherOwner]]);
    await db.close();
  });

  it('expires by tenant and owner scope, audits once, preserves active rows, and serializes concurrent cleanup', async () => {
    const expiredIds: string[] = [];
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      for (const [scope, ownerId, title] of [
        ['workspace', null, 'Expired workspace memory'],
        ['user', owner, 'Expired personal memory']
      ] as const) {
        const result = await c.query<{ id: string }>(
          `INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,
            expires_at,created_at,consented_by,created_by)
           VALUES(app_tenant_id(),$1,$2,$3,'An expired durable fact',now()-interval '1 day',
            now()-interval '2 days',app_user_id(),app_user_id()) RETURNING id`,
          [scope, ownerId, title]
        );
        expiredIds.push(result.rows[0]!.id);
      }
      await c.query(
        `INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,expires_at,
          consented_by,created_by) VALUES(app_tenant_id(),'user',app_user_id(),'Active memory',
          'Keep this fact',now()+interval '2 days',app_user_id(),app_user_id())`
      );
    });
    let otherExpiredId = '';
    await db.withTenantScope({ tenantId: otherTenant, userId: otherOwner }, async (c) => {
      const result = await c.query<{ id: string }>(
        `INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,
          expires_at,created_at,consented_by,created_by)
         VALUES(app_tenant_id(),'user',app_user_id(),'Other tenant expired memory',
          'Must remain until its tenant is processed',now()-interval '1 day',now()-interval '2 days',
          app_user_id(),app_user_id()) RETURNING id`
      );
      otherExpiredId = result.rows[0]!.id;
    });

    const concurrent = await Promise.all([
      cleanupTenantExpiredMemories(db, tenant, 1),
      cleanupTenantExpiredMemories(db, tenant, 1)
    ]);
    expect(concurrent.reduce((sum, value) => sum + value, 0)).toBe(2);
    expect(await cleanupTenantExpiredMemories(db, tenant, 1)).toBe(0);
    const own = await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => ({
      rows: await c.query('SELECT id FROM agent_memories WHERE tenant_id=app_tenant_id()'),
      audits: await c.query(
        "SELECT target_id FROM audit_logs WHERE tenant_id=app_tenant_id() AND action='memory.expired' AND target_type='agent_memory' AND target_id=ANY($1::uuid[])",
        [expiredIds]
      )
    }));
    expect(own.rows.rows).toHaveLength(1);
    expect(own.audits.rows).toHaveLength(2);
    const other = await db.withTenantScope({ tenantId: otherTenant, userId: otherOwner }, (c) =>
      c.query('SELECT id FROM agent_memories WHERE tenant_id=app_tenant_id() AND id=$1', [
        otherExpiredId
      ])
    );
    expect(other.rows).toHaveLength(1);
  });

  it('runs the scheduled cleanup entrypoint in a separate process and reports only an aggregate', async () => {
    let id = '';
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      const row = await c.query<{ id: string }>(
        `INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,expires_at,
          created_at,consented_by,created_by) VALUES(app_tenant_id(),'user',app_user_id(),
          'Process cleanup fixture','Secret body excluded from logs',now()-interval '1 day',
          now()-interval '2 days',app_user_id(),app_user_id()) RETURNING id`
      );
      id = row.rows[0]!.id;
    });
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
        'apps/api/src/run-memory-cleanup.ts'
      ],
      { env: { ...process.env, MEMORY_CLEANUP_TENANT_ID: tenant }, timeout: 30000 }
    );
    expect(stdout).toContain('"event":"memory.expiry_cleanup"');
    expect(stdout).toContain('"deleted":1');
    expect(stdout).not.toContain('Secret body excluded from logs');
    const removed = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('SELECT id FROM agent_memories WHERE tenant_id=app_tenant_id() AND id=$1', [id])
    );
    expect(removed.rows).toHaveLength(0);
  });
});
