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
  it.each([
    'S3_ENDPOINT',
    'AWS_ENDPOINT_URL',
    'AWS_ENDPOINT_URL_S3',
    'AWS_ENDPOINT_URL_STS',
    'AWS_PROFILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY'
  ])('rejects %s in default-chain mode', (name) => {
    expect(() =>
      loadConfig({
        ...base,
        STORAGE_DRIVER: 's3',
        S3_BUCKET: 'private',
        S3_REGION: 'us-east-1',
        S3_CREDENTIAL_MODE: 'default-chain',
        [name]: 'unexpected'
      })
    ).toThrow(name);
  });
  it('validates the selected credential mode', () => {
    const env = { ...base, STORAGE_DRIVER: 's3', S3_BUCKET: 'private', S3_REGION: 'us-east-1' };
    expect(loadConfig({ ...env, S3_CREDENTIAL_MODE: 'default-chain' }).S3_CREDENTIAL_MODE).toBe(
      'default-chain'
    );
    expect(() => loadConfig({ ...env, S3_CREDENTIAL_MODE: 'other' })).toThrow('S3_CREDENTIAL_MODE');
    expect(
      loadConfig({ ...env, S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' })
        .S3_CREDENTIAL_MODE
    ).toBe('static');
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
