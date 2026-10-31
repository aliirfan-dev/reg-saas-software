import type { SessionStore } from '@rag/security';
import type { Database } from './client.js';

export class PostgresSessionStore implements SessionStore {
  constructor(private readonly database: Database) {}

  async create(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.database.query(
      'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [userId, tokenHash, expiresAt]
    );
  }

  async find(tokenHash: string): Promise<{
    userId: string;
    expiresAt: Date;
    revokedAt: Date | null;
    accountStatus: 'active' | 'suspended';
  } | null> {
    const result = await this.database.query<{
      user_id: string;
      expires_at: Date;
      revoked_at: Date | null;
      status: 'active' | 'suspended';
    }>(
      `SELECT s.user_id, s.expires_at, s.revoked_at, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`,
      [tokenHash]
    );
    const row = result.rows[0];
    return row
      ? {
          userId: row.user_id,
          expiresAt: row.expires_at,
          revokedAt: row.revoked_at,
          accountStatus: row.status
        }
      : null;
  }

  async revoke(tokenHash: string): Promise<void> {
    await this.database.query(
      'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [tokenHash]
    );
  }
}
