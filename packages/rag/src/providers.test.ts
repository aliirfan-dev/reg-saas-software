import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompatibleProvider } from './providers.js';
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
describe('compatible provider', () => {
  it('sends embedding and chat requests with credential only in authorization', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 2 } })
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'answer' } }],
            usage: { prompt_tokens: 3, completion_tokens: 4 }
          })
        )
      );
    globalThis.fetch = fetch;
    const p = new CompatibleProvider('https://provider.test/v1');
    expect(await p.embed({ model: 'embed', text: ['text'], credential: 'secret' })).toEqual({
      vectors: [[0.1, 0.2]],
      inputTokens: 2
    });
    expect(
      (
        await p.answer({
          model: 'chat',
          credential: 'secret',
          instructions: 'grounded',
          question: 'q',
          context: [{ source: 'doc', text: 'context' }]
        })
      ).text
    ).toBe('answer');
    expect(fetch.mock.calls[0]![1].headers.authorization).toBe('Bearer secret');
  });
  it('rejects missing credentials and provider errors', async () => {
    const p = new CompatibleProvider();
    await expect(p.embed({ model: 'x', text: ['a'], credential: '' })).rejects.toThrow(
      'not configured'
    );
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
    await expect(p.embed({ model: 'x', text: ['a'], credential: 'secret' })).rejects.toThrow('401');
  });
});
