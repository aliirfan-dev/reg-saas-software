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

export class GeminiProvider implements ChatProvider, EmbeddingProvider {
  constructor(private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta') {}
  async embed(input: { model: string; text: string[]; credential: string }) {
    if (!input.credential) throw new UnconfiguredProviderError();
    const vectors: number[][] = [];
    for (const text of input.text) {
      const r = await fetch(
        `${this.baseUrl}/models/${input.model}:embedContent?key=${encodeURIComponent(input.credential)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: { parts: [{ text }] } })
        }
      );
      if (!r.ok) throw new Error(`Gemini request failed: ${r.status}`);
      vectors.push(((await r.json()) as { embedding: { values: number[] } }).embedding.values);
    }
    return { vectors, inputTokens: 0 };
  }
  async answer(input: {
    model: string;
    credential: string;
    instructions: string;
    question: string;
    context: { source: string; text: string }[];
  }) {
    if (!input.credential) throw new UnconfiguredProviderError();
    const context = input.context.map((c) => `[${c.source}] ${c.text}`).join('\n');
    const r = await fetch(
      `${this.baseUrl}/models/${input.model}:generateContent?key=${encodeURIComponent(input.credential)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: `${input.instructions}\nUse only this context:\n${context}` }]
          },
          contents: [{ parts: [{ text: input.question }] }]
        })
      }
    );
    if (!r.ok) throw new Error(`Gemini request failed: ${r.status}`);
    const x = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return {
      text: x.candidates?.[0]?.content?.parts?.[0]?.text ?? '',
      inputTokens: 0,
      outputTokens: 0
    };
  }
}
