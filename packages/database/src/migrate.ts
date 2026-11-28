import { loadRootEnv, resolveMigrationDirectory } from './migration-paths.js';
import { databaseTarget } from '../../shared/src/release.js';
import { runMigrations } from './migration-runner.js';

if (process.env.NODE_ENV === 'production') {
  databaseTarget(process.env, 'MIGRATION_DATABASE_URL');
} else await loadRootEnv(import.meta.url);
const databaseUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error('MIGRATION_DATABASE_URL or DATABASE_URL is required for migrations');

await runMigrations(databaseUrl, resolveMigrationDirectory(import.meta.url));
