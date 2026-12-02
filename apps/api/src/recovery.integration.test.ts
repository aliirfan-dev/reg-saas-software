import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '@rag/database';
import type { ProviderResolver } from '@rag/rag';
import { encryptCredential, decryptCredential } from '@rag/security';
import { runMigrations } from '../../../packages/database/src/migration-runner.js';
import { DocumentWorker } from './document-worker.js';
import { LocalPrivateStorage } from './local-storage.js';

const exec = promisify(execFile);
const pass = randomUUID();
const secret = randomUUID();
const docker = async (...args: string[]) =>
  (
    await exec('docker', args, { env: { ...process.env, POSTGRES_PASSWORD: pass }, timeout: 90000 })
  ).stdout.trim();
let container = '',
  tmp = '',
  port = '',
  fingerprint = '';
const source = 'drill_source',
  target = 'rag_restore_drill';
const archive = '/drill/good.gpg';
const tenant = randomUUID(),
  other = randomUUID(),
  bot = randomUUID(),
  user = randomUUID(),
  doc = randomUUID();
const content = Buffer.from('Shipping is available on Tuesdays.');
const url = (db: string) => 'postgresql://postgres:' + pass + '@127.0.0.1:' + port + '/' + db;
const inside = (...args: string[]) => docker('exec', container, ...args);
const recover = (mode: string, file = archive, dir = '/drill/source', db = target) =>
  docker(
    'exec',
    '-e',
    'GNUPGHOME=/drill/keys',
    '-e',
    'TMPDIR=/drill/tmp',
    '-e',
    'BACKUP_SIGNER=' + fingerprint,
    '-e',
    'BACKUP_RECIPIENT=' + fingerprint,
    '-e',
    'PGUSER=postgres',
    '-e',
    'PGDATABASE=' + source,
    '-e',
    'RECOVERY_ISOLATED=yes',
    '-e',
    'RECOVERY_QUIESCED=yes',
    '-e',
    'RESTORE_DATABASE=' + db,
    '-e',
    'LOCAL_STORAGE_PATH=' + dir,
    container,
    'bash',
    '/drill/recovery.sh',
    mode,
    file
  );
const resolver: ProviderResolver = {
  resolve: () => ({
    async embed({ credential, text }) {
      if (credential !== secret) throw new Error('Incorrect recovered credential');
      return { vectors: text.map(() => [1, 0]), inputTokens: text.length };
    },
    async answer() {
      throw new Error('Unused in restore drill');
    }
  })
};
async function processDoc(name: string, root: string, reindex = false) {
  const db = createDatabase(url(name));
  try {
    expect(
      await new DocumentWorker(db, new LocalPrivateStorage(root), resolver).process(
        tenant,
        user,
        doc,
        reindex
      )
    ).toMatchObject({ status: 'indexed', chunks: 1 });
  } finally {
    await db.close();
  }
}

describe('encrypted recovery set in an isolated PostgreSQL cluster', () => {
  beforeAll(async () => {
    const endpoint =
      process.env.DOCKER_HOST ||
      (await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'));
    if (!/^(unix:\/\/\/|npipe:\/\/)/.test(endpoint))
      throw new Error('Local Docker socket required');
    tmp = await mkdtemp(join(tmpdir(), 'rag-drill-'));
    vi.stubEnv('CREDENTIAL_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    container = await docker(
      'run',
      '--detach',
      '--pull=never',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-p',
      '127.0.0.1::5432',
      '-e',
      'POSTGRES_PASSWORD',
      'pgvector/pgvector:pg16'
    );
    if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Unexpected drill container ID');
    port = (await docker('port', container, '5432/tcp')).match(/^127\.0\.0\.1:(\d+)$/)?.[1] ?? '';
    for (let i = 0; ; i++) {
      try {
        await inside('pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
        break;
      } catch (e) {
        if (i >= 40) throw e;
        await delay(500);
      }
    }
    await inside('createdb', '-U', 'postgres', source);
    await inside('psql', '-U', 'postgres', '-c', 'CREATE ROLE rag_runtime NOSUPERUSER NOBYPASSRLS');
    await runMigrations(url(source), resolve('packages/database/migrations'));
    await inside(
      'mkdir',
      '-m',
      '700',
      '-p',
      '/drill/tmp',
      '/drill/keys',
      '/drill/source',
      '/drill/empty'
    );
    await docker('cp', resolve('scripts/recovery.sh'), container + ':/drill/recovery.sh');
    await inside(
      'gpg',
      '--homedir',
      '/drill/keys',
      '--batch',
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-gen-key',
      'DR fixture',
      'default',
      'default',
      '1d'
    );
    fingerprint = (
      await inside('gpg', '--homedir', '/drill/keys', '--with-colons', '--list-secret-keys')
    )
      .split('\n')
      .find((l) => l.startsWith('fpr:'))!
      .split(':')[9]!;
    const local = join(tmp, 'source');
    const storage = new LocalPrivateStorage(local);
    const object = await storage.put({
      tenantId: tenant,
      documentId: doc,
      contentType: 'text/plain',
      bytes: content
    });
    await docker('cp', local + '/.', container + ':/drill/source/');
    const c = new Client({ connectionString: url(source) });
    await c.connect();
    try {
      await c.query(
        "INSERT INTO tenants(id,name,slug) VALUES($1,'First','first'),($2,'Second','second')",
        [tenant, other]
      );
      await c.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'drill@example.invalid','fixture')",
        [user]
      );
      await c.query("INSERT INTO chatbots(id,tenant_id,name) VALUES($1,$2,'Support')", [
        bot,
        tenant
      ]);
      const ks = await c.query(
        "INSERT INTO knowledge_sources(tenant_id,chatbot_id,name) VALUES($1,$2,'Guide') RETURNING id",
        [tenant, bot]
      );
      await c.query(
        "INSERT INTO documents(id,tenant_id,knowledge_source_id,storage_key,filename,mime_type,byte_size,status) VALUES($1,$2,$3,$4,'guide.txt','text/plain',$5,'queued')",
        [doc, tenant, ks.rows[0].id, object.key, content.length]
      );
      await c.query(
        "INSERT INTO provider_credentials(tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES($1,'embedding','openai','fixture',$2,'drill')",
        [tenant, encryptCredential(secret)]
      );
      await c.query("INSERT INTO invoices(tenant_id,amount_cents,status) VALUES($1,123,'issued')", [
        tenant
      ]);
      await c.query(
        "INSERT INTO audit_logs(tenant_id,action,target_type) VALUES($1,'fixture','document')",
        [tenant]
      );
    } finally {
      await c.end();
    }
    await processDoc(source, local);
    await recover('backup');
  }, 180000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    try {
      if (/^[a-f0-9]{64}$/.test(container)) await docker('rm', '--force', container);
    } finally {
      if (tmp) await rm(tmp, { force: true, recursive: true });
    }
  }, 60000);
  it('restores the ledger, records, restricted tenant views, usable vectors, credential and worker input', async () => {
    await recover('verify');
    await recover('restore', archive, '/drill/restored');
    const a = new Client({ connectionString: url(source) }),
      b = new Client({ connectionString: url(target) });
    await a.connect();
    await b.connect();
    try {
      for (const table of [
        'schema_migrations',
        'tenants',
        'invoices',
        'audit_logs',
        'usage_records',
        'documents',
        'document_chunks',
        'embeddings'
      ]) {
        const query =
          'SELECT md5(string_agg(row_to_json(t)::text, chr(10) ORDER BY row_to_json(t)::text)) AS digest FROM ' +
          table +
          ' t';
        const expected = (await a.query(query)).rows;
        expect(expected[0].digest).toBeTruthy();
        expect((await b.query(query)).rows).toEqual(expected);
      }
      expect(
        decryptCredential(
          (await b.query('SELECT encrypted_secret FROM provider_credentials')).rows[0]
            .encrypted_secret
        ) === secret
      ).toBe(true);
      await b.query('BEGIN');
      await b.query('SET LOCAL ROLE rag_runtime');
      await b.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      expect(
        (await b.query("SELECT embedding <=> '[1,0]'::vector AS distance FROM embeddings")).rows
      ).toEqual([{ distance: 0 }]);
      await b.query("SELECT set_config('app.tenant_id',$1,true)", [other]);
      expect((await b.query('SELECT id FROM documents')).rowCount).toBe(0);
      expect((await b.query('SELECT embedding FROM embeddings')).rowCount).toBe(0);
      expect((await b.query('UPDATE documents SET progress=0 WHERE id=$1', [doc])).rowCount).toBe(
        0
      );
      await b.query('ROLLBACK');
    } finally {
      await a.end();
      await b.end();
    }
    const dest = join(tmp, 'restored');
    await mkdir(dest);
    await docker('cp', container + ':/drill/restored/.', dest);
    expect(await new LocalPrivateStorage(dest).get(tenant + '/' + doc)).toEqual(content);
    await processDoc(target, dest, true);
    await expect(recover('restore', archive, '/drill/another')).rejects.toThrow();
    await inside('test', '!', '-e', '/drill/another');
  }, 90000);
  it('restores the pinned S3 version and refuses to overwrite an object created after preflight', async () => {
    const db = 'drill_s3';
    await inside('createdb', '-U', 'postgres', '-T', source, db);
    const c = new Client({ connectionString: url(db) });
    await c.connect();
    try {
      await c.query('UPDATE documents SET storage_key=$1 WHERE id=$2', [
        'tenants/' + tenant + '/documents/' + doc,
        doc
      ]);
    } finally {
      await c.end();
    }
    await inside('mkdir', '-p', '/drill/mock-s3/bin');
    await docker(
      'cp',
      resolve('apps/api/src/fixtures/recovery-s3-cli.sh'),
      container + ':/drill/mock-s3/bin/aws'
    );
    await inside('chmod', '700', '/drill/mock-s3/bin/aws');
    await inside('cp', '/drill/source/' + tenant + '/' + doc, '/drill/mock-s3/source');
    const run = (action: 'backup' | 'restore', destination: string) =>
      docker(
        'exec',
        '-e',
        'PATH=/drill/mock-s3/bin:/usr/local/bin:/usr/bin:/bin',
        '-e',
        'STORAGE_DRIVER=s3',
        '-e',
        'S3_REGION=us-east-1',
        '-e',
        'S3_BUCKET=' + (action === 'backup' ? 'fixture-source' : 'rag-restore-fixture'),
        '-e',
        'PGUSER=postgres',
        '-e',
        'PGDATABASE=' + db,
        '-e',
        'RESTORE_DATABASE=' + destination,
        '-e',
        'RECOVERY_QUIESCED=yes',
        '-e',
        'RECOVERY_ISOLATED=yes',
        '-e',
        'GNUPGHOME=/drill/keys',
        '-e',
        'BACKUP_SIGNER=' + fingerprint,
        '-e',
        'BACKUP_RECIPIENT=' + fingerprint,
        container,
        'bash',
        '/drill/recovery.sh',
        action,
        '/drill/s3.gpg'
      );
    await run('backup', 'rag_restore_s3');
    await run('restore', 'rag_restore_s3');
    await inside('cmp', '/drill/mock-s3/source', '/drill/mock-s3/restored');
    await inside('sh', '-c', 'echo concurrent-writer > /drill/mock-s3/restored');
    await expect(run('restore', 'rag_restore_s3_race')).rejects.toThrow();
    expect(await inside('cat', '/drill/mock-s3/restored')).toBe('concurrent-writer');
  }, 90000);
  it('refuses damaged ciphertext before creating a restore destination', async () => {
    await inside('bash', '-c', 'head -c 200 /drill/good.gpg > /drill/corrupt.gpg');
    await expect(
      recover('restore', '/drill/corrupt.gpg', '/drill/bad', 'rag_restore_bad')
    ).rejects.toThrow();
    await inside('test', '!', '-e', '/drill/bad');
    expect(
      await inside(
        'psql',
        '-U',
        'postgres',
        '-Atc',
        "SELECT count(*) FROM pg_database WHERE datname='rag_restore_bad'"
      )
    ).toBe('0');
  });
  it('refuses overwrite and incomplete source storage and cleans unpublished scratch', async () => {
    await expect(recover('backup')).rejects.toThrow();
    await expect(recover('backup', '/drill/incomplete.gpg', '/drill/empty')).rejects.toThrow();
    await inside('test', '!', '-e', '/drill/incomplete.gpg');
    expect(await inside('ls', '-A', '/drill/tmp')).toBe('');
    expect(await inside('find', '/drill', '-name', '.rag-unpublished.*')).toBe('');
    await recover('verify');
  });
});
