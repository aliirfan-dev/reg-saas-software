import { manifests } from './fixtures/release-env.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { SMTPServer } from 'smtp-server';
import { generate } from 'selfsigned';
import { createDatabase, type Database } from '@rag/database';
import { hashToken, hashPassword } from '@rag/security';
import { createMailAdapter, DevelopmentMailAdapter, type MailAdapter } from './mail.js';
import { MembershipService } from './memberships.js';
import { AuthenticationService } from './auth.js';
import { PostgresRateLimiter } from './security.js';
import { handleApiRequest } from './routes.js';

const origin = 'https://workspace.example.invalid';
const smtpPassword = randomUUID();
const settings = {
  MAIL_DRIVER: 'smtp',
  MAIL_FROM_ADDRESS: 'accounts@example.invalid',
  MAIL_FROM_NAME: 'Workspace Accounts',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '587',
  SMTP_SECURE: 'false',
  SMTP_USERNAME: 'local-test',
  SMTP_PASSWORD: smtpPassword
};
describe('mail startup configuration', () => {
  it.each(['development', 'test'] as const)('keeps the %s outbox local', (mode) => {
    expect(createMailAdapter(mode, origin, {})).toBeInstanceOf(DevelopmentMailAdapter);
  });
  it('exits the real production API bootstrap before listening without SMTP', () => {
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
          ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'].includes(name.toUpperCase())
        )
      ),
      ...manifests().api,
      ...settings,
      SMTP_HOST: ''
    };
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('./server.ts', import.meta.url))],
      { env, encoding: 'utf8', timeout: 20000, windowsHide: true }
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.stderr.includes('Invalid SMTP configuration: SMTP_HOST')).toBe(true);
    expect((child.stderr + child.stdout).includes(smtpPassword)).toBe(false);
  }, 25000);
  it('requires SMTP in production and reports field names without values', () => {
    expect(() => createMailAdapter('production', origin, {})).toThrow('SMTP_HOST');
    expect(() =>
      createMailAdapter('production', origin, { ...settings, MAIL_DRIVER: 'development' })
    ).toThrow('must be smtp');
    for (const field of Object.keys(settings).filter((key) => key !== 'MAIL_DRIVER')) {
      expect(() => createMailAdapter('production', origin, { ...settings, [field]: '' })).toThrow(
        field
      );
    }
    expect(() => createMailAdapter('production', 'http://app.example', settings)).toThrow('HTTPS');
    expect(() =>
      createMailAdapter('production', origin, {
        ...settings,
        MAIL_FROM_NAME: 'Name\r\nBcc: unsafe@example.invalid'
      })
    ).toThrow('MAIL_FROM_NAME');
  });
});

describe('mail workflows through a local authenticated STARTTLS relay', () => {
  const tenant = randomUUID(),
    owner = randomUUID(),
    ownerEmail = owner + '@example.invalid';
  const password = 'Secure reset test ' + randomUUID();
  const messages: { recipient: string; raw: string }[] = [];
  let db: Database,
    auth: AuthenticationService,
    members: MembershipService,
    server: SMTPServer,
    mail: MailAdapter,
    session: string;
  let rejection = false;
  let fixtureTls: { key: string; cert: string };
  const initialTrust = getCACertificates();
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error('Mail integration tests require PostgreSQL');
    // Trust only this ephemeral test certificate in addition to the normal roots.
    const cert = await generate([{ name: 'commonName', value: 'localhost' }], {
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]
    });
    fixtureTls = { key: cert.private, cert: cert.cert };
    setDefaultCACertificates([...initialTrust, cert.cert]);
    server = new SMTPServer({
      key: cert.private,
      cert: cert.cert,
      logger: false,
      disableReverseLookup: true,
      onAuth: (auth, session, cb) =>
        session.secure && auth.username === settings.SMTP_USERNAME && auth.password === smtpPassword
          ? cb(null, { user: 'test' })
          : cb(new Error('Rejected')),
      onData: (stream, session, cb) => {
        let raw = '';
        stream.setEncoding('utf8');
        stream.on('data', (part) => {
          raw += part;
        });
        stream.on('end', () => {
          if (rejection) return cb(new Error('Rejected fixture ' + smtpPassword));
          messages.push({
            recipient: session.envelope.rcptTo[0]!.address,
            raw: raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=')
          });
          cb(null, 'accepted');
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    mail = createMailAdapter('production', origin, {
      ...settings,
      SMTP_PORT: String((server.server.address() as AddressInfo).port)
    });
    db = createDatabase(process.env.DATABASE_URL);
    auth = new AuthenticationService(db);
    members = new MembershipService(db);
    await db.query('INSERT INTO tenants(id,name,slug) VALUES($1,$2,$3)', [
      tenant,
      'SMTP Workspace',
      tenant
    ]);
    await db.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      owner,
      ownerEmail,
      await hashPassword(password)
    ]);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES(app_tenant_id(),$1,'client_owner')",
        [owner]
      )
    );
    session = (await auth.login(ownerEmail, password))!.token;
  }, 30000);
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(resolve));
    setDefaultCACertificates(initialTrust);
    await db?.close();
  });
  const post = (path: string, data: unknown) =>
    handleApiRequest(
      new Request(origin + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': randomUUID(),
          cookie: 'session=' + session + '; csrf=test',
          'x-csrf-token': 'test'
        },
        body: JSON.stringify(data)
      }),
      {
        database: db,
        auth,
        memberships: members,
        mail,
        limiter: new PostgresRateLimiter(db),
        config: { NODE_ENV: 'production', APP_BASE_URL: origin }
      }
    );
  const invite = (email: string) =>
    post('/v1/tenants/' + tenant + '/invitations', { email, role: 'client_member' });
  const reset = (email: string) => post('/v1/auth/password-reset/request', { email });
  function tokenFor(email: string, path: string) {
    const message = messages.filter((m) => m.recipient === email).at(-1);
    expect(!!message).toBe(true);
    expect(message!.raw.includes(origin + path + '#token=')).toBe(true);
    expect(message!.raw.includes('Workspace Accounts <accounts@example.invalid>')).toBe(true);
    return message!.raw.match(/#token=([\w-]{43})/)![1]!;
  }
  it('supports implicit TLS and refuses plaintext downgrade before SMTP authentication', async () => {
    for (const secure of [true, false]) {
      let authenticated = false,
        delivered = false;
      const relay = new SMTPServer({
        ...fixtureTls,
        secure,
        disabledCommands: ['STARTTLS'],
        logger: false,
        disableReverseLookup: true,
        onAuth: (auth, session, cb) => {
          authenticated = true;
          cb(null, { user: auth.username });
        },
        onData: (stream, session, cb) => {
          stream.on('end', () => {
            delivered = true;
            cb();
          });
          stream.resume();
        }
      });
      await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
      try {
        const adapter = createMailAdapter('production', origin, {
          ...settings,
          SMTP_SECURE: String(secure),
          SMTP_PORT: String((relay.server.address() as AddressInfo).port)
        });
        const delivery = adapter.send({
          to: 'receiver@example.invalid',
          subject: 'Local test',
          text: 'Transport verification'
        });
        if (secure) await delivery;
        else await expect(delivery).rejects.toThrow('Mail relay did not confirm acceptance');
        expect(authenticated).toBe(secure);
        expect(delivered).toBe(secure);
      } finally {
        await new Promise<void>((resolve) => relay.close(resolve));
      }
    }
  }, 15000);
  it('delivers addressed workspace invitations, rolls back rejection, and rejects expired and reused links', async () => {
    const email = randomUUID() + '@example.invalid';
    const issued = await invite(email);
    expect(issued.status).toBe(201);
    const original = tokenFor(email, '/accept-invitation');
    expect((await issued.text()).includes(original)).toBe(false);
    expect(messages.at(-1)!.raw.includes('SMTP Workspace')).toBe(true);
    expect(messages.at(-1)!.raw.includes('7 days')).toBe(true);
    const invitations = () =>
      db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query(
          'SELECT token_hash,expires_at>now() AS valid,extract(epoch from expires_at-created_at)::int AS lifetime FROM invitations WHERE tenant_id=app_tenant_id() AND email=$1',
          [email]
        )
      );
    rejection = true;
    try {
      const failed = await invite(email);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: 'MAIL_UNAVAILABLE' });
    } finally {
      rejection = false;
    }
    const rows = (await invitations()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lifetime).toBe(7 * 24 * 3600);
    expect(rows[0]?.token_hash === hashToken(original) && rows[0]?.valid).toBe(true);
    expect((await invite(email)).status).toBe(201);
    expect(await members.acceptInvitation(original, password)).toBe(false);
    const active = tokenFor(email, '/accept-invitation');
    expect(await members.acceptInvitation(active, password)).toBe(true);
    expect(await members.acceptInvitation(active, password)).toBe(false);
    expect((await invitations()).rows.filter((r) => r.valid)).toHaveLength(1);
  });
  it('keeps reset receipts generic, rolls back SMTP failures, and never logs tokens, links or relay errors', async () => {
    const logs = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {})
    ];
    try {
      const present = await reset(ownerEmail),
        missing = await reset(randomUUID() + '@example.invalid');
      expect([present.status, missing.status]).toEqual([202, 202]);
      expect(await present.json()).toEqual(await missing.json());
      await vi.waitFor(() => expect(messages.some((m) => m.recipient === ownerEmail)).toBe(true), {
        timeout: 5000
      });
      const first = tokenFor(ownerEmail, '/reset-password');
      const rows = () =>
        db.query(
          'SELECT token_hash, used_at,extract(epoch from expires_at-created_at)::int AS lifetime FROM password_reset_tokens WHERE user_id=$1',
          [owner]
        );
      await vi.waitFor(async () => expect((await rows()).rows).toHaveLength(1));
      rejection = true;
      const failed = await reset(ownerEmail);
      expect(failed.status).toBe(202);
      expect(await failed.json()).toEqual({ ok: true });
      await vi.waitFor(
        () =>
          expect(logs[0]).toHaveBeenCalledWith(
            expect.stringContaining('"event":"password_reset.error"')
          ),
        { timeout: 5000 }
      );
      const after = (await rows()).rows;
      expect(after).toHaveLength(1);
      expect(after[0]?.lifetime).toBe(30 * 60);
      expect(after[0]?.token_hash === hashToken(first)).toBe(true);
      rejection = false;
      await auth.requestPasswordReset(ownerEmail, mail, origin);
      const second = tokenFor(ownerEmail, '/reset-password');
      expect(await auth.resetPassword(first, await hashPassword(password))).toBe(false);
      await db.query("UPDATE users SET status='suspended' WHERE id=$1", [owner]);
      expect(await auth.resetPassword(second, await hashPassword(password))).toBe(false);
      await db.query("UPDATE users SET status='active' WHERE id=$1", [owner]);
      expect(await auth.resetPassword(second, await hashPassword(password))).toBe(true);
      expect(await auth.resetPassword(second, await hashPassword(password))).toBe(false);
      const captured = JSON.stringify(logs.map((s) => s.mock.calls));
      for (const secret of [smtpPassword, first, second, origin + '/reset-password'])
        expect(captured.includes(secret)).toBe(false);
    } finally {
      rejection = false;
      for (const s of logs) s.mockRestore();
    }
  });
});
