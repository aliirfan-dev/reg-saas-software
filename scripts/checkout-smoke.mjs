/* global process, URL, TextDecoder, Buffer */
// Injected only by the isolated Docker smoke harness, never by the release entrypoint.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { startApi } from '../apps/api/src/start-api.ts';
const db = new URL(process.env.DATABASE_URL);
const api = new URL(process.env.API_BASE_URL);
const secret = process.env.SMOKE_SETTLEMENT_KEY;
if (
  db.hostname !== '127.0.0.1' ||
  db.pathname !== '/web_smoke' ||
  api.protocol !== 'https:' ||
  api.hostname !== 'api.rag.test' ||
  process.env.API_BIND_HOST !== '127.0.0.1' ||
  process.env.NODE_ENV !== 'development' ||
  !secret ||
  secret.length < 32
)
  throw Error('Requires disposable loopback fixtures');
await startApi(
  {
    account: 'smoke',
    environment: 'sandbox',
    origin: api.origin,
    async create({ checkoutId }) {
      return { externalId: checkoutId, url: api.origin + '/health/live#checkout-fixture' };
    },
    async verifyWebhook(raw, headers) {
      const expected = createHmac('sha256', secret).update(raw).digest();
      const received = Buffer.from(headers.get('signature') ?? '', 'hex');
      if (received.length !== expected.length || !timingSafeEqual(expected, received))
        throw Error('Invalid fixture signature');
      return JSON.parse(new TextDecoder().decode(raw));
    },
    async reconcile() {
      throw Error('Fixture requires explicit settlement');
    }
  },
  {
    async sendChallenge({ destination, code, challengeId }) {
      if (destination !== '+12025550101')
        throw Error('Only the disposable phone fixture is supported');
      const { Client } = await import('pg');
      const client = new Client({ connectionString: db.href });
      await client.connect();
      try {
        await client.query("SELECT pg_notify('smoke_phone',$1)", [
          JSON.stringify({ challengeId, code })
        ]);
      } finally {
        await client.end();
      }
    }
  },
  async (input) => {
    const target = new URL(input);
    if (target.origin !== 'https://docs.example.com') throw Error('Unexpected fixture origin');
    const bot = target.pathname.slice(1);
    if (!/^[a-f0-9-]{36}$/.test(bot) && !['guide', 'returns'].includes(bot))
      throw Error('Invalid fixture');
    return {
      url: target.href,
      html:
        bot === 'guide'
          ? '<h1>Guide</h1><a href="/returns">Returns</a><script>hidden()</script>'
          : bot === 'returns'
            ? '<p>Returns are accepted for fourteen days.</p>'
            : '<body><script src="' +
              process.env.APP_BASE_URL +
              '/widget.js" data-api="' +
              api.origin +
              '" data-bot="' +
              bot +
              '"></script></body>'
    };
  }
);
