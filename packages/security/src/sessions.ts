import { createHash, randomBytes } from 'node:crypto';

export type SessionStore = {
  create(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  find(tokenHash: string): Promise<{
    userId: string;
    expiresAt: Date;
    revokedAt: Date | null;
    accountStatus: 'active' | 'suspended';
  } | null>;
  revoke(tokenHash: string): Promise<void>;
};

export type Session = { token: string; expiresAt: Date };

export async function createSession(
  store: SessionStore,
  userId: string,
  ttlMs = 1000 * 60 * 60 * 24 * 7
): Promise<Session> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs);
  await store.create(userId, hashToken(token), expiresAt);
  return { token, expiresAt };
}

export async function validateSession(store: SessionStore, token: string): Promise<string | null> {
  const record = await store.find(hashToken(token));
  if (
    !record ||
    record.revokedAt ||
    record.expiresAt <= new Date() ||
    record.accountStatus !== 'active'
  )
    return null;
  return record.userId;
}

export async function revokeSession(store: SessionStore, token: string): Promise<void> {
  await store.revoke(hashToken(token));
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
