import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
function key() {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) throw new Error('CREDENTIAL_ENCRYPTION_KEY is required');
  const value = Buffer.from(raw, 'base64');
  if (value.length !== 32) throw new Error('CREDENTIAL_ENCRYPTION_KEY must be base64 32 bytes');
  return value;
}
export function encryptCredential(secret: string): Buffer {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key(), iv),
    body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), body]);
}
export function decryptCredential(v: Buffer): string {
  if (v[0] !== 1) throw new Error('Unsupported credential version');
  const d = createDecipheriv('aes-256-gcm', key(), v.subarray(1, 13));
  d.setAuthTag(v.subarray(13, 29));
  return Buffer.concat([d.update(v.subarray(29)), d.final()]).toString('utf8');
}
