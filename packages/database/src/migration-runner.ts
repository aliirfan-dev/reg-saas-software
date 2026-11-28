import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from 'pg';

export async function runMigrations(connectionString: string, directory: string) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    // This database-local, two-integer key is reserved for schema migrations.
    // Use a session lock because individual files commit independently.
    await client.query("SET lock_timeout = '60s'");
    try {
      await client.query(
        "SELECT pg_advisory_lock(hashtext('rag-platform'), hashtext('schema-migrations'))"
      );
    } catch (error) {
      if ((error as { code?: string }).code === '55P03')
        throw new Error('Timed out waiting 60s for the database migration lock', { cause: error });
      throw error;
    }
    await client.query('RESET lock_timeout');

    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const ledger = await client.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations ORDER BY filename'
    );
    const files = new Map<string, { sql: string; checksum: string }>();
    for (const filename of (await readdir(directory))
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      // Keep the original runner's exact UTF-8 input, including line endings.
      const sql = await readFile(join(directory, filename), 'utf8');
      files.set(filename, { sql, checksum: createHash('sha256').update(sql).digest('hex') });
    }
    // Validate the entire history before executing even the first pending file.
    for (const { filename, checksum } of ledger.rows) {
      const file = files.get(filename);
      if (!file) throw new Error(`Applied migration file is missing: ${filename}`);
      if (file.checksum !== checksum)
        throw new Error(
          `Migration checksum mismatch: ${filename}. Restore the applied file and investigate the ledger before retrying.`
        );
      files.delete(filename);
    }
    for (const [filename, { sql, checksum }] of files) {
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
          filename,
          checksum
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Failed to apply migration ${filename}`, { cause: error });
      }
      console.log(`Applied ${filename}`);
    }
  } finally {
    // Closing this dedicated session releases its lock, including on errors.
    await client.end();
  }
}
