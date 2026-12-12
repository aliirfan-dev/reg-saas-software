import {
  databaseTarget,
  invalid,
  validateReleaseIdentity,
  webSettings
} from '../../../packages/shared/src/release.js';
import { loadConfig } from './config.js';
import { loadOperations } from './operations.js';
import { createMailAdapter } from './mail.js';
import type { Database } from '@rag/database';
type Env = NodeJS.ProcessEnv;
export function checkRelease(web: Env, api: Env, worker: Env, migration: Env) {
  for (const e of [web, api, worker, migration]) validateReleaseIdentity(e);
  webSettings(web);
  for (const key of [
    'DATABASE_URL',
    'MIGRATION_DATABASE_URL',
    'QUEUE_URL',
    'CREDENTIAL_ENCRYPTION_KEY',
    'SMTP_PASSWORD',
    'S3_SECRET_ACCESS_KEY'
  ])
    if (web[key]) invalid('web must not receive ' + key);
  for (const key of ['SMTP_PASSWORD', 'MIGRATION_DATABASE_URL'])
    if (worker[key]) invalid('worker must not receive ' + key);
  for (const key of [
    'DATABASE_URL',
    'CREDENTIAL_ENCRYPTION_KEY',
    'SMTP_PASSWORD',
    'S3_SECRET_ACCESS_KEY',
    'QUEUE_URL'
  ])
    if (migration[key]) invalid('migration must not receive ' + key);
  for (const env of [web, migration]) {
    for (const name of [
      'S3_ACCESS_KEY_ID',
      'S3_SESSION_TOKEN',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_SECURITY_TOKEN'
    ]) {
      if (env[name] !== undefined) invalid('storage credentials outside runtime: ' + name);
    }
  }
  for (const e of [api, worker]) {
    if (
      e.S3_CREDENTIAL_MODE === 'ecs-task-role' &&
      Object.hasOwn(e, 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI')
    )
      invalid('stored manifest must omit AWS_CONTAINER_CREDENTIALS_RELATIVE_URI');
    loadConfig(e);
    loadOperations(e);
  }
  createMailAdapter('production', api.APP_BASE_URL!, api);
  const target = databaseTarget(migration, 'MIGRATION_DATABASE_URL');
  const runtime = databaseTarget(api, 'DATABASE_URL');
  if (
    target.host !== runtime.host ||
    target.pathname !== runtime.pathname ||
    target.username === runtime.username
  )
    invalid('migration database target or role');
  for (const field of ['RELEASE_ID', 'APP_BASE_URL', 'API_BASE_URL'])
    if (api[field] !== worker[field] || web[field] !== api[field])
      invalid('release mismatch ' + field);
  if (migration.RELEASE_ID !== web.RELEASE_ID) invalid('migration release mismatch');
  const mode = api.S3_CREDENTIAL_MODE ?? 'static';
  if (mode !== (worker.S3_CREDENTIAL_MODE ?? 'static'))
    invalid('worker mismatch S3_CREDENTIAL_MODE');
  for (const field of [
    'DATABASE_URL',
    'QUEUE_URL',
    'STORAGE_DRIVER',
    'S3_BUCKET',
    'S3_REGION',
    'S3_ENDPOINT',
    'S3_FORCE_PATH_STYLE',
    ...(mode === 'static' ? ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] : []),
    'CREDENTIAL_ENCRYPTION_KEY',
    'PROVIDER_PRICING_USD_MICROS_PER_MILLION',
    'PROVIDER_ALLOWED_BASE_URLS'
  ])
    if (api[field] !== worker[field]) invalid('worker mismatch ' + field);
}
export async function assertRuntimeRole(db: Pick<Database, 'query'>) {
  try {
    const result = await db.query(
      `SELECT NOT EXISTS (
         SELECT FROM pg_roles r
         WHERE pg_has_role(current_user, r.oid, 'MEMBER') AND (
           r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
           OR r.oid IN (SELECT relowner FROM pg_class WHERE oid IN
             ('public.documents'::regclass, 'public.schema_migrations'::regclass))
           OR has_table_privilege(r.oid, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           OR has_any_column_privilege(r.oid, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,REFERENCES')
         )
       ) AS safe`
    );
    if (result.rows[0]?.safe === true) return;
  } catch {
    /* Connection errors may include secret material. */
  }
  throw new Error('Production database runtime role check failed');
}
