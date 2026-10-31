import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import {
  loadRootEnv,
  resolveMigrationDirectory,
  resolveRepositoryRoot
} from './migration-paths.js';

const moduleUrl = new URL('./migrate.ts', import.meta.url).href;

describe('migration path resolution', () => {
  it('resolves migrations next to the database package rather than packages/', () => {
    expect(resolveMigrationDirectory(moduleUrl)).toBe(
      resolve(process.cwd(), 'packages/database/migrations')
    );
    expect(resolveRepositoryRoot(moduleUrl)).toBe(resolve(process.cwd()));
  });

  it('does not override an explicitly supplied environment variable', async () => {
    const original = process.env.MIGRATION_DATABASE_URL;
    process.env.MIGRATION_DATABASE_URL = 'postgresql://explicit.example.invalid/database';
    await loadRootEnv(moduleUrl);
    expect(process.env.MIGRATION_DATABASE_URL).toBe(
      'postgresql://explicit.example.invalid/database'
    );
    if (original === undefined) delete process.env.MIGRATION_DATABASE_URL;
    else process.env.MIGRATION_DATABASE_URL = original;
  });
});
