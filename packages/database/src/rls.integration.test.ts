import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from './client.js';

const databaseUrl = process.env.DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;
let database: Database;
const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const userA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
let tenantBBotId: string;

describeDatabase('PostgreSQL RLS tenant isolation', () => {
  beforeAll(async () => {
    database = createDatabase(databaseUrl!);
    await database.query(
      "INSERT INTO tenants (id, name, slug) VALUES ($1, 'A', 'rls-a'), ($2, 'B', 'rls-b') ON CONFLICT DO NOTHING",
      [tenantA, tenantB]
    );
    await database.query(
      "INSERT INTO users (id, email, password_hash) VALUES ($1, 'rls@example.invalid', 'test') ON CONFLICT DO NOTHING",
      [userA]
    );
    await database.withTenantScope({ tenantId: tenantA, userId: userA }, (client) =>
      client.query(
        "INSERT INTO chatbots (tenant_id, name) VALUES (app_tenant_id(), 'A bot') ON CONFLICT DO NOTHING"
      )
    );
    const tenantBResult = await database.withTenantScope(
      { tenantId: tenantB, userId: userA },
      (client) =>
        client.query<{ id: string }>(
          "INSERT INTO chatbots (tenant_id, name) VALUES (app_tenant_id(), 'B bot') RETURNING id"
        )
    );
    tenantBBotId = tenantBResult.rows[0]!.id;
  });

  afterAll(async () => database.close());

  it('cannot read or modify another tenant chatbot', async () => {
    const result = await database.withTenantScope({ tenantId: tenantA, userId: userA }, (client) =>
      client.query('SELECT id FROM chatbots WHERE id = $1', [tenantBBotId])
    );
    expect(result.rows).toEqual([]);
    const update = await database.withTenantScope({ tenantId: tenantA, userId: userA }, (client) =>
      client.query('UPDATE chatbots SET name = $1 WHERE id = $2 RETURNING id', [
        'compromised',
        tenantBBotId
      ])
    );
    expect(update.rows).toEqual([]);
  });

  it('cannot insert a row attributed to another tenant', async () => {
    await expect(
      database.withTenantScope({ tenantId: tenantB, userId: userA }, (client) =>
        client.query("INSERT INTO chatbots (tenant_id, name) VALUES ($1, 'forbidden')", [tenantA])
      )
    ).rejects.toThrow();
  });

  it('records the applied migration checksum', async () => {
    const sql =
      "SELECT filename, checksum FROM public.schema_migrations WHERE filename = '001_initial.sql'";
    await expect(database.query(sql)).rejects.toMatchObject({ code: '42501' });
    const migrator = createDatabase(process.env.MIGRATION_DATABASE_URL!);
    try {
      const result = await migrator.query<{ filename: string; checksum: string }>(sql);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]!.checksum).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await migrator.close();
    }
  });
});
