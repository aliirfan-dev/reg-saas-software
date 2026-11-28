import { randomBytes, randomUUID } from 'node:crypto';
export function manifests() {
  const web: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    RELEASE_ID: 'f'.repeat(40),
    APP_BASE_URL: 'https://app.example.invalid',
    API_BASE_URL: 'https://api.example.invalid'
  };
  const shared = {
    ...web,
    DATABASE_URL: 'postgresql://runtime:' + randomUUID() + '@db.invalid/rag?sslmode=verify-full',
    QUEUE_URL: 'rediss://default:' + randomUUID() + '@redis.invalid/4',
    STORAGE_DRIVER: 's3',
    S3_REGION: 'test',
    S3_BUCKET: 'private-fixture',
    S3_ACCESS_KEY_ID: randomUUID(),
    S3_SECRET_ACCESS_KEY: randomUUID(),
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    TRUSTED_PROXY_IPS: '127.0.0.1'
  };
  const api = {
    ...shared,
    MAIL_DRIVER: 'smtp',
    SMTP_HOST: 'smtp.example.invalid',
    SMTP_PORT: '587',
    SMTP_SECURE: 'false',
    MAIL_FROM_NAME: 'Fixture',
    MAIL_FROM_ADDRESS: 'test@example.invalid',
    SMTP_USERNAME: 'fixture',
    SMTP_PASSWORD: randomUUID()
  };
  const migration = {
    NODE_ENV: 'production',
    RELEASE_ID: web.RELEASE_ID,
    MIGRATION_DATABASE_URL: shared.DATABASE_URL.replace('runtime:', 'migrator:')
  };
  return { web, api, worker: { ...shared }, migration };
}
