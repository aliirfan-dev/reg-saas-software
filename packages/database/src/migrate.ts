import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { loadRootEnv, resolveMigrationDirectory } from './migration-paths.js';

await loadRootEnv(import.meta.url);
const databaseUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error('MIGRATION_DATABASE_URL or DATABASE_URL is required for migrations');

const directory = resolveMigrationDirectory(import.meta.url);
const pool = new Pool({ connectionString: databaseUrl });

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = new Set(
    (await pool.query<{ filename: string }>('SELECT filename FROM schema_migrations')).rows.map(
      (row) => row.filename
    )
  );
  for (const filename of (await readdir(directory))
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    if (applied.has(filename)) continue;
    const sql = await readFile(join(directory, filename), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    await pool.query('BEGIN');
    try {
      await pool.query(sql);
      await pool.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
        filename,
        checksum
      ]);
      await pool.query('COMMIT');
      console.log(`Applied ${filename}`);
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await pool.end();
}
