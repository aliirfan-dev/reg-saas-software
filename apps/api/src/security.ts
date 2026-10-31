import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database } from '@rag/database';

export class PostgresRateLimiter {
  constructor(private readonly database: Database) {}
  async allow(bucketKey: string, limit: number): Promise<boolean> {
    const result = await this.database.query<{ count: number }>(
      `INSERT INTO rate_limit_windows (bucket_key, window_start, count)
       VALUES ($1, date_trunc('minute', now()), 1)
       ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = rate_limit_windows.count + 1
       RETURNING count`,
      [bucketKey]
    );
    return result.rows[0]!.count <= limit;
  }
}

export function createCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}
export function validCsrf(cookie: string | null, header: string | null): boolean {
  if (!cookie || !header) return false;
  const left = Buffer.from(cookie);
  const right = Buffer.from(header);
  return left.length === right.length && timingSafeEqual(left, right);
}
