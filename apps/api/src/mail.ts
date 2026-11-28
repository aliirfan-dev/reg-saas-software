import nodemailer from 'nodemailer';
import { z } from 'zod';

export type MailMessage = { to: string; subject: string; text: string };
export interface MailAdapter {
  send(message: MailMessage): Promise<void>;
}
export class DevelopmentMailAdapter implements MailAdapter {
  readonly outbox: MailMessage[] = [];
  async send(message: MailMessage) {
    this.outbox.push(message);
  }
}
export class MailDeliveryError extends Error {
  constructor() {
    super('Mail relay did not confirm acceptance');
  }
}

const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/);
const smtpConfig = z.object({
  SMTP_HOST: line.regex(/^[a-zA-Z0-9.:-]+$/),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  SMTP_SECURE: z.enum(['true', 'false']),
  SMTP_USERNAME: line,
  SMTP_PASSWORD: z.string().refine((s) => s.trim().length > 0),
  MAIL_FROM_ADDRESS: z.string().email(),
  MAIL_FROM_NAME: line
});

// Only the API needs SMTP credentials. The worker uses the shared storage config.
export function createMailAdapter(
  mode: 'production' | 'development' | 'test',
  appBaseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): MailAdapter {
  const driver = env.MAIL_DRIVER ?? (mode === 'production' ? 'smtp' : 'development');
  if (driver === 'development' && mode !== 'production') return new DevelopmentMailAdapter();
  if (driver !== 'smtp')
    throw new Error(
      'MAIL_DRIVER must be smtp in production; valid drivers are smtp and development'
    );
  const config = smtpConfig.safeParse(env);
  if (!config.success)
    throw new Error(
      'Invalid SMTP configuration: ' + config.error.issues.map((i) => i.path.join('.')).join(', ')
    );
  if (mode === 'production') {
    for (const name of ['SMTP_USERNAME', 'SMTP_PASSWORD'] as const) {
      if (/^(?:change-me|replace-me|<[^>]*>)$/i.test(config.data[name].trim()))
        throw new Error('Invalid SMTP configuration: ' + name);
    }
  }
  const base = new URL(appBaseUrl);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(mode === 'production' ? ['https:'] : ['http:', 'https:']).includes(base.protocol)
  )
    throw new Error('APP_BASE_URL must be a trusted web origin; production email requires HTTPS');
  const c = config.data;
  const transport = nodemailer.createTransport({
    host: c.SMTP_HOST,
    port: c.SMTP_PORT,
    secure: c.SMTP_SECURE === 'true',
    requireTLS: c.SMTP_SECURE === 'false',
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    auth: { user: c.SMTP_USERNAME, pass: c.SMTP_PASSWORD },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true
  });
  return {
    async send(message) {
      try {
        const result = await transport.sendMail({
          ...message,
          from: { name: c.MAIL_FROM_NAME, address: c.MAIL_FROM_ADDRESS }
        });
        if (result.accepted.length !== 1 || result.rejected.length) throw new MailDeliveryError();
      } catch {
        // Relay responses can echo recipients, credentials or message content.
        throw new MailDeliveryError();
      }
    }
  };
}
export function actionLink(
  origin: string,
  path: '/accept-invitation' | '/reset-password',
  token: string
) {
  const url = new URL(path, origin);
  // Fragments are visible to the recipient's browser but never sent in HTTP access logs.
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}
