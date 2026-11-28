import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from './migration-runner.js';
import { resolveMigrationDirectory } from './migration-paths.js';

describe('PostgreSQL migration safety', () => {
  let admin: Client;
  let schema: string;
  let directory: string;
  let url: URL;
  const children = new Set<ChildProcess>();

  beforeEach(async () => {
    const connection = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!connection) throw new Error('Migration integration tests require PostgreSQL');
    admin = new Client({ connectionString: connection });
    await admin.connect();
    schema = 'migration_test_' + randomUUID().replaceAll('-', '');
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query('SET search_path TO ' + schema);
    directory = await mkdtemp(join(tmpdir(), 'rag-migrations-'));
    url = new URL(connection);
    url.searchParams.set('options', '-c search_path=' + schema);
  });
  afterEach(async () => {
    for (const child of children) child.kill();
    children.clear();
    await admin.query('ROLLBACK');
    // Only the uniquely named schema created for this test is removed.
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  });
  const migrate = () => runMigrations(url.href, directory);
  const ledger = async () =>
    (
      await admin.query(
        'SELECT filename,checksum,applied_at::text FROM schema_migrations ORDER BY filename'
      )
    ).rows;

  it('accepts the original 12 ledger entries without rewriting checksums or timestamps', async () => {
    const source = resolveMigrationDirectory(import.meta.url);
    const files = (await readdir(source)).filter((f) => f.endsWith('.sql')).sort();
    // Reproduce the original schema and hashing algorithm independently.
    await admin.query(
      'CREATE TABLE schema_migrations(filename text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const history = files.filter((f) => /^0(0[1-9]|1[0-2])_/.test(f));
    expect(history).toHaveLength(12);
    for (const name of history) {
      const sql = await readFile(join(source, name), 'utf8');
      await writeFile(join(directory, name), sql);
      await admin.query("INSERT INTO schema_migrations VALUES ($1,$2,'2025-01-01')", [
        name,
        createHash('sha256').update(sql).digest('hex')
      ]);
    }
    const before = await ledger();
    await migrate();
    expect(await ledger()).toEqual(before);
  });

  it('rejects changed or missing history before an earlier-sorting pending file can run', async () => {
    const file = join(directory, '002_original.sql');
    await writeFile(file, 'CREATE TABLE original(id integer);\r\n');
    await migrate();
    const before = await ledger();
    await writeFile(join(directory, '001_pending.sql'), 'CREATE TABLE pending(id integer)');
    // Even a line-ending change must not silently bless a new checksum.
    await writeFile(file, 'CREATE TABLE original(id integer);\n');
    await expect(migrate()).rejects.toThrow(/checksum mismatch: 002_original/);
    await rm(file);
    await expect(migrate()).rejects.toThrow(/missing: 002_original/);
    expect(await ledger()).toEqual(before);
    expect(
      (await admin.query("SELECT to_regclass('pending') AS relation")).rows[0].relation
    ).toBeNull();
  });

  it('rolls back DDL and DML, keeps earlier commits and releases the lock for retry', async () => {
    await writeFile(join(directory, '001_base.sql'), 'CREATE TABLE events(id integer PRIMARY KEY)');
    const next = join(directory, '002_event.sql');
    await writeFile(
      next,
      'CREATE TABLE artifact(id integer); INSERT INTO events VALUES (1); SELECT 1/0'
    );
    await expect(migrate()).rejects.toThrow('002_event.sql');
    expect((await ledger()).map((r) => r.filename)).toEqual(['001_base.sql']);
    expect((await admin.query('SELECT * FROM events')).rowCount).toBe(0);
    expect(
      (await admin.query("SELECT to_regclass('artifact') AS relation")).rows[0].relation
    ).toBeNull();
    await writeFile(next, 'CREATE TABLE artifact(id integer); INSERT INTO events VALUES (1)');
    await migrate();
    const after = await ledger();
    await migrate();
    expect(await ledger()).toEqual(after);
    expect((await admin.query('SELECT * FROM events')).rows).toEqual([{ id: 1 }]);
  });

  function launch(label: string) {
    const target = new URL(url);
    const name = schema + label;
    target.searchParams.set('application_name', name);
    const moduleUrl = new URL('./migration-runner.ts', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import {runMigrations} from ${JSON.stringify(moduleUrl)}; await runMigrations(process.env.MIGRATION_DATABASE_URL,process.argv[1])`,
        directory
      ],
      {
        env: { ...process.env, MIGRATION_DATABASE_URL: target.href },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      }
    );
    children.add(child);
    let error = '';
    child.stderr.on('data', (part) => {
      error += part.toString();
    });
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        children.delete(child);
        resolve(code);
      });
    });
    return { child, exit, name, error: () => error };
  }

  it.each([false, true])(
    'serializes real processes and releases session ownership (terminate holder: %s)',
    async (terminate) => {
      await admin.query('CREATE TABLE gate(id integer)');
      await writeFile(
        join(directory, '001_once.sql'),
        'SELECT * FROM gate; CREATE TABLE applied_once(id integer PRIMARY KEY); INSERT INTO applied_once VALUES (1);'
      );
      // Hold the first runner inside its migration until the second is observed waiting on it.
      await admin.query('BEGIN');
      await admin.query('LOCK gate IN ACCESS EXCLUSIVE MODE');
      const first = launch('_a');
      const blocking = async (name: string) =>
        (
          await admin.query(
            'SELECT pg_blocking_pids(pid) AS blockers,pid FROM pg_stat_activity WHERE application_name=$1',
            [name]
          )
        ).rows[0];
      try {
        await vi.waitFor(
          async () => {
            // pg_stat_activity snapshots are otherwise cached inside this control transaction.
            await admin.query('SELECT pg_stat_clear_snapshot()');
            expect((await blocking(first.name))?.blockers.length).toBeGreaterThan(0);
          },
          { timeout: 15000 }
        );
        const firstPid = (await blocking(first.name)).pid;
        const second = launch('_b');
        await vi.waitFor(
          async () => {
            await admin.query('SELECT pg_stat_clear_snapshot()');
            expect((await blocking(second.name))?.blockers).toContain(firstPid);
          },
          { timeout: 15000 }
        );
        if (terminate) {
          first.child.kill('SIGKILL');
          expect(await first.exit).not.toBe(0);
        }
        await admin.query('COMMIT');
        if (!terminate) expect(await first.exit, first.error()).toBe(0);
        expect(await second.exit, second.error()).toBe(0);
        expect((await ledger()).map((r) => r.filename)).toEqual(['001_once.sql']);
        expect((await admin.query('SELECT * FROM applied_once')).rows).toEqual([{ id: 1 }]);
      } finally {
        await admin.query('ROLLBACK');
      }
    },
    45000
  );
});
