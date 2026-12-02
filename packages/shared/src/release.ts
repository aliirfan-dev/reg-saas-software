import { isIP } from 'node:net';

type Env = NodeJS.ProcessEnv;
export function invalid(name: string): never {
  throw new Error('Invalid production setting: ' + name);
}
function required(env: Env, key: string) {
  const value = env[key];
  if (!value?.trim() || /^(?:change-me|replace-me|replace-with-.+|<[^>]*>)$/i.test(value))
    invalid(key);
  return value;
}
function url(env: Env, key: string) {
  try {
    return new URL(required(env, key));
  } catch {
    return invalid(key);
  }
}
export function secureOrigin(value: string | undefined) {
  try {
    const u = new URL(value ?? '');
    return (
      u.protocol === 'https:' &&
      u.origin === value &&
      !u.hostname.includes('*') &&
      !u.hostname.endsWith('.') &&
      u.hostname !== 'localhost' &&
      !u.hostname.endsWith('.localhost') &&
      !isIP(u.hostname.replace(/^\[|\]$/g, ''))
    );
  } catch {
    return false;
  }
}
function privateListener(env: Env, key: string) {
  const ip = env[key];
  if (ip === undefined) return;
  if (isIP(ip) === 4 && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(ip))
    return;
  if (isIP(ip) === 6 && (ip === '::1' || /^f[cd]/i.test(ip))) return;
  invalid(key);
}
export function webSettings(env: Env) {
  privateListener(env, 'WEB_BIND_HOST');
  if (
    env.WEB_PORT !== undefined &&
    (!/^\d+$/.test(env.WEB_PORT) || Number(env.WEB_PORT) < 1 || Number(env.WEB_PORT) > 65535)
  )
    invalid('WEB_PORT');
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') invalid('NODE_TLS_REJECT_UNAUTHORIZED');
  if (
    Object.keys(env).some((k) =>
      /^NEXT_PUBLIC_.*(?:SECRET|PASSWORD|TOKEN|API_KEY|ENCRYPTION_KEY|DATABASE_URL|QUEUE_URL)/i.test(
        k
      )
    )
  )
    invalid('public secret variable');
  for (const key of ['APP_BASE_URL', 'API_BASE_URL']) if (!secureOrigin(env[key])) invalid(key);
  if (env.CORS_ORIGINS !== undefined && env.CORS_ORIGINS !== env.APP_BASE_URL)
    invalid('CORS_ORIGINS');
  if (!/^[a-f0-9]{40}$/.test(env.RELEASE_ID ?? '')) invalid('RELEASE_ID');
}
export function proxyPeers(raw: string | undefined) {
  if (raw === undefined || raw === '') return [];
  const list = raw.split(',').map((s) => s.trim());
  if (list.some((ip) => !isIP(ip) || ip === '0.0.0.0' || ip === '::')) invalid('TRUSTED_PROXY_IPS');
  return list;
}
export function databaseTarget(env: Env, key: string) {
  const db = url(env, key);
  if (
    !['postgres:', 'postgresql:'].includes(db.protocol) ||
    !db.username ||
    !db.password ||
    !/^\/[A-Za-z0-9_-]+$/.test(db.pathname) ||
    db.searchParams.get('sslmode') !== 'verify-full' ||
    [...db.searchParams.keys()].some((k) => !['sslmode', 'sslrootcert'].includes(k)) ||
    db.searchParams.getAll('sslmode').length !== 1 ||
    db.hash ||
    db.password === 'change-me'
  )
    invalid(key);
  return db;
}
export function serviceSettings(env: Env) {
  webSettings(env);
  privateListener(env, 'API_BIND_HOST');
  databaseTarget(env, 'DATABASE_URL');
  const q = url(env, 'QUEUE_URL');
  if (
    q.protocol !== 'rediss:' ||
    !q.password ||
    q.password === 'change-me' ||
    !/^\/(?:0|[1-9]\d*)$/.test(q.pathname) ||
    q.search ||
    q.hash
  )
    invalid('QUEUE_URL');
  const key = required(env, 'CREDENTIAL_ENCRYPTION_KEY');
  const bytes = Buffer.from(key, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== key || new Set(bytes).size === 1)
    invalid('CREDENTIAL_ENCRYPTION_KEY');
  if (env.STORAGE_DRIVER !== 's3') invalid('STORAGE_DRIVER');
  for (const name of ['S3_BUCKET', 'S3_REGION']) required(env, name);
  if ((env.S3_CREDENTIAL_MODE ?? 'static') === 'static') {
    required(env, 'S3_ACCESS_KEY_ID');
    required(env, 'S3_SECRET_ACCESS_KEY');
  }
  if (
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.S3_BUCKET!) ||
    env.S3_BUCKET!.includes('..') ||
    isIP(env.S3_BUCKET!)
  )
    invalid('S3_BUCKET');
  proxyPeers(env.TRUSTED_PROXY_IPS);
  if (env.MIGRATION_DATABASE_URL) invalid('MIGRATION_DATABASE_URL in runtime');
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') invalid('NODE_TLS_REJECT_UNAUTHORIZED');
}
export function validateReleaseIdentity(env: Env) {
  if (env.NODE_ENV !== 'production') invalid('NODE_ENV');
  if (!/^[a-f0-9]{40}$/.test(env.RELEASE_ID ?? '')) invalid('RELEASE_ID');
}
