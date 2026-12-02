import { once } from 'node:events';
import { Agent, createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { createPrivateStorage } from './storage.js';

const wire = vi.hoisted(() => ({ send: vi.fn(), explicitCredentials: false }));
// Keep the real SDK provider chain, signer, endpoint resolver and serializers. Only the final S3 transport is local.
vi.mock('@aws-sdk/client-s3', async (original) => {
  const sdk = await original<typeof import('@aws-sdk/client-s3')>();
  return {
    ...sdk,
    S3Client: class extends sdk.S3Client {
      constructor(config: import('@aws-sdk/client-s3').S3ClientConfig) {
        wire.explicitCredentials = Object.hasOwn(config, 'credentials');
        super({ ...config, requestHandler: { handle: wire.send } });
      }
    }
  };
});

const base = {
  APP_BASE_URL: 'http://localhost',
  API_BASE_URL: 'http://localhost',
  DATABASE_URL: 'fixture',
  STORAGE_DRIVER: 's3',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'private-fixture',
  S3_CREDENTIAL_MODE: 'default-chain'
};

describe('workload identity S3 signing', () => {
  let dir: string;
  let reads: number;
  let unavailable: boolean;
  let current: { AccessKeyId: string; SecretAccessKey: string; Token: string; Expiration: string };
  const issue = () => ({
    AccessKeyId: randomUUID(),
    SecretAccessKey: randomUUID(),
    Token: randomUUID(),
    Expiration: new Date(Date.now() + 3600000).toISOString()
  });
  let paths: (string | undefined)[];
  const ecs = createServer((req, res) => {
    paths.push(req.url);
    reads++;
    res.writeHead(unavailable ? 403 : 200, { 'content-type': 'application/json' });
    res.end(unavailable ? '{}' : JSON.stringify(current));
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'rag-sdk-'));
    const profile = join(dir, 'config');
    await writeFile(profile, '[default]\nendpoint_url = https://override.invalid\n');
    for (const key of Object.keys(process.env).filter((k) => k.startsWith('AWS_')))
      vi.stubEnv(key, undefined);
    vi.stubEnv('AWS_CONFIG_FILE', profile);
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(dir, 'empty'));
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    ecs.listen(0, '127.0.0.1');
    await once(ecs, 'listening');
    vi.stubEnv(
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'http://127.0.0.1:' + (ecs.address() as AddressInfo).port + '/credentials'
    );
    paths = [];
    reads = 0;
    unavailable = false;
    current = issue();
    wire.send.mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => ecs.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  it('signs with the task session, ignores profile endpoint overrides and renews after expiry on the same client', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let signed = 0;
    wire.send.mockImplementation(async (request) => {
      expect(request.hostname).toBe('private-fixture.s3.us-east-1.amazonaws.com');
      // Assert booleans to keep signing material out of failure diagnostics.
      expect(request.headers['x-amz-security-token'] === current.Token).toBe(true);
      expect(
        request.headers.authorization?.includes('Credential=' + current.AccessKeyId + '/')
      ).toBe(true);
      signed++;
      return { response: { statusCode: 204, headers: {} } };
    });
    const store = createPrivateStorage(loadConfig(base));
    expect(wire.explicitCredentials).toBe(false);
    await store.remove('tenants/fixture/documents/first');
    const firstReads = reads;
    expect(firstReads).toBeGreaterThan(0);
    vi.setSystemTime(new Date(Date.parse(current.Expiration) + 1000));
    current = issue();
    await store.remove('tenants/fixture/documents/second');
    expect(reads).toBeGreaterThan(firstReads);
    expect(signed).toBe(2);
  });
  const ecsMode = { ...base, S3_CREDENTIAL_MODE: 'ecs-task-role' };
  const relative = '/v2/credentials/' + randomUUID();
  it.each([
    ['AWS_PROFILE', 'rogue'],
    ['AWS_CONFIG_FILE', 'rogue.ini'],
    ['AWS_SHARED_CREDENTIALS_FILE', 'rogue.ini'],
    ['AWS_WEB_IDENTITY_TOKEN_FILE', 'rogue.token'],
    ['AWS_ROLE_ARN', 'rogue'],
    ['AWS_ROLE_SESSION_NAME', 'rogue'],
    ['AWS_CONTAINER_CREDENTIALS_FULL_URI', 'http://127.0.0.1/rogue'],
    ['AWS_CONTAINER_AUTHORIZATION_TOKEN', randomUUID()],
    ['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE', 'rogue.token'],
    ['AWS_ACCESS_KEY_ID', randomUUID()],
    ['AWS_SECRET_ACCESS_KEY', randomUUID()],
    ['AWS_SESSION_TOKEN', randomUUID()],
    ['AWS_SECURITY_TOKEN', randomUUID()],
    ['S3_ACCESS_KEY_ID', randomUUID()],
    ['S3_SECRET_ACCESS_KEY', randomUUID()],
    ['S3_SESSION_TOKEN', randomUUID()],
    ['S3_ENDPOINT', 'https://s3.invalid'],
    ['AWS_ENDPOINT_URL_S3', 'https://s3.invalid'],
    ['AWS_EC2_METADATA_SERVICE_ENDPOINT', 'http://127.0.0.1/rogue']
  ])('rejects competing %s before credential or S3 traffic', (name, value) => {
    expect(() =>
      createPrivateStorage(
        loadConfig({ ...ecsMode, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: relative, [name]: value })
      )
    ).toThrow(name);
    expect(reads).toBe(0);
    expect(wire.send.mock.calls.length).toBe(0);
  });
  it.each([
    undefined,
    '',
    '//server/path',
    'http://127.0.0.1/path',
    relative + '?token=bad',
    relative + '#frag',
    relative + '/../x',
    relative + '%2f',
    '/v2/credentials/invalid'
  ])('fails closed for missing or malformed relative URI %#', (uri) => {
    expect(() =>
      createPrivateStorage(loadConfig({ ...ecsMode, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: uri }))
    ).toThrow('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI');
    expect(reads).toBe(0);
    expect(wire.send.mock.calls.length).toBe(0);
  });
  function routeTaskEndpointToFixture() {
    const remoteHosts: string[] = [];
    const port = (ecs.address() as AddressInfo).port;
    // Observe the real provider's chosen destination before redirecting its socket to the fixture.
    vi.spyOn(Agent.prototype, 'createConnection').mockImplementation((options) => {
      remoteHosts.push(String(options.host));
      if (options.host !== '169.254.170.2') throw new Error('Unexpected metadata destination');
      return connect(port, '127.0.0.1');
    });
    return remoteHosts;
  }

  for (const field of ['AccessKeyId', 'SecretAccessKey', 'Token'] as const) {
    it.each([
      ['empty', ''],
      ['whitespace only', ' \t'],
      ['leading whitespace', ' fixture'],
      ['trailing whitespace', 'fixture ']
    ])(`rejects %s in ${field} before initial and renewed S3 transport`, async (_, invalid) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      routeTaskEndpointToFixture();
      const config = loadConfig({ ...ecsMode, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: relative });
      const store = createPrivateStorage(config);
      wire.send.mockResolvedValue({ response: { statusCode: 204, headers: {} } });
      const denied = { message: 'ECS task credentials unavailable' };
      current[field] = invalid;
      await expect(store.remove('fixture')).rejects.toMatchObject(denied);
      expect(wire.send).toHaveBeenCalledTimes(0);

      current = issue();
      await store.remove('fixture');
      expect(wire.send).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.parse(current.Expiration) + 1000);
      current = issue();
      current[field] = invalid;
      const priorReads = reads;
      await expect(store.remove('fixture')).rejects.toMatchObject(denied);
      expect(reads).toBeGreaterThan(priorReads);
      expect(wire.send).toHaveBeenCalledTimes(1);
    });
  }

  it('uses only the ECS relative endpoint through renewal and fails closed when renewal is denied', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const awsDir = join(dir, '.aws');
    await mkdir(awsDir);
    await writeFile(
      join(awsDir, 'credentials'),
      '[default]\naws_access_key_id=' +
        randomUUID() +
        '\naws_secret_access_key=' +
        randomUUID() +
        '\n'
    );
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    for (const name of [
      'AWS_CONFIG_FILE',
      'AWS_SHARED_CREDENTIALS_FILE',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'AWS_EC2_METADATA_DISABLED'
    ])
      vi.stubEnv(name, undefined);
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', relative);
    const remoteHosts = routeTaskEndpointToFixture();
    const port = (ecs.address() as AddressInfo).port;
    const store = createPrivateStorage(loadConfig({ ...process.env, ...ecsMode }));
    // Inject competing sources AFTER validation. Neither initial resolution nor a failed refresh may use them.
    vi.stubEnv('AWS_ACCESS_KEY_ID', randomUUID());
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', randomUUID());
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', 'http://127.0.0.1:' + port + '/alternate');
    vi.stubEnv('AWS_ROLE_ARN', 'rogue');
    vi.stubEnv('AWS_WEB_IDENTITY_TOKEN_FILE', join(dir, 'token'));
    await writeFile(join(dir, 'token'), randomUUID());
    wire.send.mockImplementation(async (req) => {
      expect(req.headers.authorization?.includes('Credential=' + current.AccessKeyId + '/')).toBe(
        true
      );
      expect(req.headers['x-amz-security-token'] === current.Token).toBe(true);
      return { response: { statusCode: 204, headers: {} } };
    });
    await store.remove('fixture');
    vi.setSystemTime(Date.parse(current.Expiration) + 1000);
    current = issue();
    await store.remove('fixture');
    vi.setSystemTime(Date.parse(current.Expiration) + 1000);
    unavailable = true;
    await expect(store.remove('fixture')).rejects.toThrow('ECS task credentials unavailable');
    expect(wire.send.mock.calls.length).toBe(2);
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(new Set(paths)).toEqual(new Set([relative]));
    expect(new Set(remoteHosts)).toEqual(new Set(['169.254.170.2']));
  }, 15000);
  it('keeps compatible-endpoint signing independent of ambient task credentials', async () => {
    const keyId = randomUUID();
    const config = loadConfig({
      ...base,
      S3_CREDENTIAL_MODE: 'static',
      S3_ENDPOINT: 'https://storage.invalid',
      S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: keyId,
      S3_SECRET_ACCESS_KEY: randomUUID()
    });
    wire.send.mockImplementation(async (request) => {
      expect(request.hostname).toBe('storage.invalid');
      expect(request.headers.authorization?.includes('Credential=' + keyId + '/')).toBe(true);
      expect(request.headers['x-amz-security-token'] === undefined).toBe(true);
      return { response: { statusCode: 204, headers: {} } };
    });
    await createPrivateStorage(config).remove('fixture');
    expect(wire.explicitCredentials).toBe(true);
    expect(reads).toBe(0);
  });
  it('fails before sending an S3 request when the task credential service denies access', async () => {
    unavailable = true;
    await expect(createPrivateStorage(loadConfig(base)).remove('fixture')).rejects.toThrow();
    expect(reads).toBeGreaterThan(0);
    expect(wire.send.mock.calls.length).toBe(0);
  });
});
