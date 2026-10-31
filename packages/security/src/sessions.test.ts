import { describe, expect, it } from 'vitest';
import {
  createSession,
  hashToken,
  revokeSession,
  validateSession,
  type SessionStore
} from './sessions.js';

function memoryStore(): SessionStore {
  const records = new Map<
    string,
    {
      userId: string;
      expiresAt: Date;
      revokedAt: Date | null;
      accountStatus: 'active' | 'suspended';
    }
  >();
  return {
    create: async (userId, tokenHash, expiresAt) =>
      void records.set(tokenHash, { userId, expiresAt, revokedAt: null, accountStatus: 'active' }),
    find: async (tokenHash) => records.get(tokenHash) ?? null,
    revoke: async (tokenHash) => {
      const record = records.get(tokenHash);
      if (record) record.revokedAt = new Date();
    }
  };
}

describe('sessions', () => {
  it('stores only a token hash and rejects a revoked session', async () => {
    const store = memoryStore();
    const session = await createSession(store, 'user-1');
    expect(session.token).toHaveLength(43);
    expect(hashToken(session.token)).not.toBe(session.token);
    expect(await validateSession(store, session.token)).toBe('user-1');
    await revokeSession(store, session.token);
    expect(await validateSession(store, session.token)).toBeNull();
  });
});
