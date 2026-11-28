import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  APP_BASE_URL: 'http://localhost:3000',
  API_BASE_URL: 'http://localhost:4000',
  DATABASE_URL: 'postgresql://example'
};

describe('storage configuration', () => {
  it('uses private local storage by default', () => {
    expect(loadConfig(base).STORAGE_DRIVER).toBe('local');
  });
  it('requires credentials for the S3 driver', () => {
    expect(() => loadConfig({ ...base, STORAGE_DRIVER: 's3' })).toThrow();
  });
  it('accepts an explicit private S3 configuration', () => {
    expect(
      loadConfig({
        ...base,
        STORAGE_DRIVER: 's3',
        S3_BUCKET: 'private-documents',
        S3_REGION: 'us-east-1',
        S3_ACCESS_KEY_ID: 'access',
        S3_SECRET_ACCESS_KEY: 'secret',
        S3_FORCE_PATH_STYLE: 'true'
      }).STORAGE_DRIVER
    ).toBe('s3');
  });
  it.each(['S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])(
    'rejects a missing or blank %s without revealing credentials',
    (name) => {
      const env: NodeJS.ProcessEnv = {
        ...base,
        STORAGE_DRIVER: 's3',
        S3_REGION: 'us-east-1',
        S3_BUCKET: 'private',
        S3_ACCESS_KEY_ID: 'fixture-id',
        S3_SECRET_ACCESS_KEY: 'fixture-secret'
      };
      delete env[name];
      expect(() => loadConfig(env)).toThrow(name);
      env[name] = '   ';
      expect(() => loadConfig(env)).toThrow(name);
    }
  );
  it.each([
    'http://storage.example',
    'ftp://storage.example',
    'https://user:pass@storage.example',
    'https://storage.example?token=value'
  ])('rejects unsafe production storage endpoint %#', (endpoint) => {
    expect(() =>
      loadConfig({
        ...base,
        NODE_ENV: 'production',
        STORAGE_DRIVER: 's3',
        S3_ENDPOINT: endpoint,
        S3_REGION: 'us-east-1',
        S3_BUCKET: 'private',
        S3_ACCESS_KEY_ID: 'fixture-id',
        S3_SECRET_ACCESS_KEY: 'fixture-secret'
      })
    ).toThrow('S3_ENDPOINT');
  });
});
