import { beforeEach, describe, expect, it } from 'vitest';
import { decryptCredential, encryptCredential } from './credentials.js';
describe('credential encryption', () => {
  beforeEach(() => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });
  it('round-trips AES-GCM without plaintext storage', () => {
    const sealed = encryptCredential('secret-value');
    expect(sealed.toString('utf8')).not.toContain('secret-value');
    expect(decryptCredential(sealed)).toBe('secret-value');
  });
  it('rejects missing or malformed keys', () => {
    delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    expect(() => encryptCredential('x')).toThrow('CREDENTIAL_ENCRYPTION_KEY');
    process.env.CREDENTIAL_ENCRYPTION_KEY = 'bad';
    expect(() => encryptCredential('x')).toThrow('base64 32 bytes');
  });
});
