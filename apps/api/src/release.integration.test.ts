import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifests } from './fixtures/release-env.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { createDatabase } from '@rag/database';
import { apiServer } from './http-server.js';
import { loadOperations } from './operations.js';
import { checkRelease, assertRuntimeRole } from './release-check.js';
import { clientAddress } from './proxy-ip.js';
import { loadConfig } from './config.js';
import { webSettings } from '../../../packages/shared/src/release.js';

describe('production release gate', () => {
  it('uses the privacy log on every reference edge listener', async () => {
    const conf = await readFile(
      new URL('../../../infrastructure/release-nginx.conf', import.meta.url),
      'utf8'
    );
    const format = conf.match(/log_format rag_private escape=json '([^']+)'/);
    expect(format?.[1]?.match(/\$\w+/g)).toEqual([
      '$time_iso8601',
      '$request_method',
      '$rag_log_path',
      '$status',
      '$request_time',
      '$request_id'
    ]);
    expect(conf).toMatch(/map \$uri \$rag_log_path\s*\{\s*default "\[redacted\]";/);
    const listeners = conf.split(/^server \{/m).slice(1);
    expect(listeners.length).toBeGreaterThan(0);
    for (const listener of listeners) {
      expect(listener.match(/access_log\s+[^;]+;/g)).toEqual([
        'access_log /dev/stdout rag_private;'
      ]);
    }
  });
  it('validates four role manifests offline and rejects secret or target drift with field-only errors', () => {
    const { web, api, worker, migration } = manifests();
    expect(() => checkRelease(web, api, worker, migration)).not.toThrow();
    const catalog = JSON.stringify([
      { provider: 'openai', kind: 'chat', model: 'fixture', input: 1, output: 2 }
    ]);
    const pricedApi = { ...api, PROVIDER_PRICING_USD_MICROS_PER_MILLION: catalog };
    expect(() => checkRelease(web, pricedApi, worker, migration)).toThrow(
      'PROVIDER_PRICING_USD_MICROS_PER_MILLION'
    );
    expect(() =>
      checkRelease(
        web,
        pricedApi,
        { ...worker, PROVIDER_PRICING_USD_MICROS_PER_MILLION: catalog },
        migration
      )
    ).not.toThrow();
    for (const name of [
      'DATABASE_URL',
      'QUEUE_URL',
      'S3_BUCKET',
      'CREDENTIAL_ENCRYPTION_KEY',
      'RELEASE_ID'
    ]) {
      const wrong = {
        ...worker,
        [name]:
          name === 'CREDENTIAL_ENCRYPTION_KEY' ? randomBytes(32).toString('base64') : 'different'
      };
      expect(() => checkRelease(web, api, wrong, migration)).toThrow(
        name === 'RELEASE_ID' ? 'RELEASE_ID' : name
      );
    }
    expect(() =>
      checkRelease(web, api, worker, { ...migration, MIGRATION_DATABASE_URL: api.DATABASE_URL })
    ).toThrow('role');
    expect(() =>
      checkRelease({ ...web, SMTP_PASSWORD: api.SMTP_PASSWORD }, api, worker, migration)
    ).toThrow('SMTP_PASSWORD');
    expect(() =>
      checkRelease(web, { ...api, MAIL_DRIVER: 'development' }, worker, migration)
    ).toThrow('MAIL_DRIVER');
    expect(() =>
      checkRelease(web, { ...api, SMTP_PASSWORD: 'replace-me' }, worker, migration)
    ).toThrow('SMTP_PASSWORD');
    expect(() => checkRelease(web, { ...api, SMTP_PASSWORD: '' }, worker, migration)).toThrow(
      'SMTP_PASSWORD'
    );
  });
  it('compares effective credential modes and targets while permitting different task identities', () => {
    const { web, api, worker, migration } = manifests();
    const chain = (env: NodeJS.ProcessEnv, id: string) => {
      const role: NodeJS.ProcessEnv = {
        ...env,
        S3_CREDENTIAL_MODE: 'default-chain',
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/' + id
      };
      delete role.S3_ACCESS_KEY_ID;
      delete role.S3_SECRET_ACCESS_KEY;
      return role;
    };
    const a = chain(api, 'api'),
      w = chain(worker, 'worker');
    expect(() => checkRelease(web, a, w, migration)).not.toThrow();
    const ecsApi: NodeJS.ProcessEnv = { ...a, S3_CREDENTIAL_MODE: 'ecs-task-role' };
    const ecsWorker: NodeJS.ProcessEnv = { ...w, S3_CREDENTIAL_MODE: 'ecs-task-role' };
    delete ecsApi.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    delete ecsWorker.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    expect(() => checkRelease(web, ecsApi, ecsWorker, migration)).not.toThrow();

    const locator = 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI';
    const apiPath = '/v2/credentials/' + randomUUID();
    const workerPath = '/v2/credentials/' + randomUUID();
    for (const path of [apiPath, '']) {
      expect(() => checkRelease(web, { ...ecsApi, [locator]: path }, ecsWorker, migration)).toThrow(
        locator
      );
      expect(() => checkRelease(web, ecsApi, { ...ecsWorker, [locator]: path }, migration)).toThrow(
        locator
      );
    }
    expect(apiPath).not.toBe(workerPath);
    expect(loadConfig({ ...ecsApi, [locator]: apiPath })[locator]).toBe(apiPath);
    expect(loadConfig({ ...ecsWorker, [locator]: workerPath })[locator]).toBe(workerPath);
    expect(() => checkRelease(web, ecsApi, w, migration)).toThrow('S3_CREDENTIAL_MODE');
    expect(() =>
      checkRelease(web, ecsApi, { ...ecsWorker, AWS_PROFILE: 'override' }, migration)
    ).toThrow('AWS_PROFILE');
    expect(() => checkRelease(web, a, worker, migration)).toThrow('S3_CREDENTIAL_MODE');
    expect(() => checkRelease(web, a, { ...w, S3_REGION: 'different' }, migration)).toThrow(
      'S3_REGION'
    );
    expect(() =>
      checkRelease(web, api, { ...worker, S3_CREDENTIAL_MODE: 'static' }, migration)
    ).not.toThrow();
    expect(() =>
      checkRelease(web, api, { ...worker, S3_SECRET_ACCESS_KEY: 'different' }, migration)
    ).toThrow('S3_SECRET_ACCESS_KEY');
  });
  it('checks mounted role files through the offline release command without outputting values', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rag-release-fixture-'));
    try {
      const files = await Promise.all(
        Object.entries(manifests()).map(async ([role, e]) => {
          const path = join(dir, role);
          await writeFile(
            path,
            Object.entries(e)
              .map(([k, v]) => k + '=' + v)
              .join('\n'),
            { mode: 0o600 }
          );
          return path;
        })
      );
      const result = await promisify(execFile)(process.execPath, [
        '--import',
        'tsx',
        'scripts/release-check.ts',
        ...files
      ]);
      expect(result.stdout.trim()).toBe(
        'Production role configuration is consistent. No services were contacted.'
      );
      expect(result.stderr).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('rejects noncanonical origins, unsafe transports, missing encryption and development storage', () => {
    const { web, api } = manifests();
    for (const value of [
      'http://a.example',
      'https://a.example/',
      'https://*.example',
      'https://a.example/path',
      'https://user@a.example',
      'https://a.example?q=1',
      'https://localhost'
    ]) {
      expect(() => webSettings({ ...web, APP_BASE_URL: value })).toThrow('APP_BASE_URL');
      expect(() => webSettings({ ...web, API_BASE_URL: value })).toThrow('API_BASE_URL');
    }
    for (const setting of [
      { CORS_ORIGINS: '*' },
      { API_BIND_HOST: '0.0.0.0' },
      { WEB_BIND_HOST: '8.8.8.8' },
      { STORAGE_DRIVER: 'local' },
      { QUEUE_URL: 'redis://redis.invalid' },
      { DATABASE_URL: 'postgres://db.invalid/rag' },
      { CREDENTIAL_ENCRYPTION_KEY: '' },
      { TRUSTED_PROXY_IPS: '0.0.0.0/0' }
    ]) {
      expect(() => loadConfig({ ...api, ...setting })).toThrow(Object.keys(setting)[0]);
    }
  });
  it('checks the real runtime role against database ownership and bypass privileges', async () => {
    const runtime = createDatabase(process.env.DATABASE_URL!),
      migrator = createDatabase(process.env.MIGRATION_DATABASE_URL!);
    try {
      await assertRuntimeRole(runtime);
      await expect(assertRuntimeRole(migrator)).rejects.toThrow('role check failed');
    } finally {
      await runtime.close();
      await migrator.close();
    }
  });
  it('denies ledger changes to the runtime login and preserves application access', async () => {
    const runtime = createDatabase(process.env.DATABASE_URL!);
    try {
      expect((await runtime.query('SELECT current_user AS login')).rows[0]?.login).toBe(
        'rag_runtime'
      );
      await runtime.query('SELECT id FROM public.documents LIMIT 1');
      for (const sql of [
        "INSERT INTO public.schema_migrations(filename,checksum) VALUES ('permission-probe','test')",
        'UPDATE public.schema_migrations SET checksum=checksum WHERE false',
        'DELETE FROM public.schema_migrations WHERE false',
        'TRUNCATE public.schema_migrations',
        'ALTER TABLE public.schema_migrations ADD COLUMN permission_probe integer',
        'DROP TABLE public.schema_migrations'
      ]) {
        await expect(
          runtime.withTransaction(async (client) => {
            await client.query(sql);
            throw new Error('Unexpected permission; rolling back');
          })
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await runtime.close();
    }
  });
  it('rejects an effective runtime ledger grant during startup', async () => {
    const migrator = createDatabase(process.env.MIGRATION_DATABASE_URL!);
    try {
      await expect(
        migrator.withTransaction(async (client) => {
          expect(
            (
              await client.query(
                "SELECT 1 FROM public.schema_migrations WHERE filename='013_protect_migration_ledger.sql'"
              )
            ).rows
          ).toHaveLength(1);
          await client.query('GRANT UPDATE (checksum) ON public.schema_migrations TO rag_runtime');
          await client.query('SET LOCAL ROLE rag_runtime');
          await expect(assertRuntimeRole(client)).rejects.toThrow('role check failed');
          throw new Error('Rollback test grant');
        })
      ).rejects.toThrow('Rollback test grant');
    } finally {
      await migrator.close();
    }
  });
  it('uses only socket identity or one IP from an explicitly trusted peer on real HTTP requests', async () => {
    for (const trusted of [[], ['127.0.0.1']]) {
      const app = apiServer(
        'http://localhost',
        loadOperations({}),
        async (req) => new Response(req.headers.get('x-forwarded-for')),
        async () => true,
        trusted
      );
      app.listen(0, '127.0.0.1');
      await once(app, 'listening');
      try {
        const url = 'http://127.0.0.1:' + (app.address() as AddressInfo).port;
        const send = async (ip: string) =>
          (await fetch(url, { headers: { 'x-forwarded-for': ip } })).text();
        expect(await send('203.0.113.5')).toBe(trusted.length ? '203.0.113.5' : '127.0.0.1');
        expect(await send('203.0.113.5, 203.0.113.6')).toBe('127.0.0.1');
      } finally {
        const closed = once(app, 'close');
        app.close();
        app.closeAllConnections();
        await closed;
      }
    }
    expect(clientAddress('::ffff:127.0.0.1', '2001:db8::1', ['127.0.0.1'])).toBe('2001:db8::1');
  });
});
