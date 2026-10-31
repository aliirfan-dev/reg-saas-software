import { UnconfiguredProviderError, type ChatProvider, type EmbeddingProvider } from './index.js';
export class CompatibleProvider implements ChatProvider, EmbeddingProvider {
  constructor(private readonly baseUrl = 'https://api.openai.com/v1') {}
  async embed(i: { model: string; text: string[]; credential: string }) {
    if (!i.credential) throw new UnconfiguredProviderError();
    const r = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${i.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: i.model, input: i.text })
    });
    if (!r.ok) throw new Error(`Provider request failed: ${r.status}`);
    const x = (await r.json()) as {
      data: { embedding: number[] }[];
      usage?: { prompt_tokens: number };
    };
    return { vectors: x.data.map((v) => v.embedding), inputTokens: x.usage?.prompt_tokens ?? 0 };
  }
  async answer(i: {
    model: string;
    credential: string;
    instructions: string;
    question: string;
    context: { source: string; text: string }[];
  }) {
    if (!i.credential) throw new UnconfiguredProviderError();
    const r = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${i.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: i.model,
        messages: [
          {
            role: 'system',
            content: `${i.instructions}\n${i.context.map((c) => `[${c.source}] ${c.text}`).join('\n')}`
          },
          { role: 'user', content: i.question }
        ]
      })
    });
    if (!r.ok) throw new Error(`Provider request failed: ${r.status}`);
    const x = (await r.json()) as {
      choices: { message: { content: string } }[];
      usage?: { prompt_tokens: number; completion_tokens: number };
    };
    return {
      text: x.choices[0]?.message.content ?? '',
      inputTokens: x.usage?.prompt_tokens ?? 0,
      outputTokens: x.usage?.completion_tokens ?? 0
    };
  }
}
