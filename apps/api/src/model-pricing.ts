import { providerNames } from '@rag/rag';
import { z } from 'zod';

// Whole USD micros per million tokens. No default prices or model fallbacks.
const rate = z.number().int().min(0).max(1_000_000_000);
const catalog = z
  .array(
    z.strictObject({
      provider: z.enum(providerNames),
      model: z
        .string()
        .min(1)
        .max(256)
        .refine((id) => id.trim() === id),
      kind: z.enum(['chat', 'embedding']),
      input: rate,
      output: rate
    })
  )
  .max(512);
type Target = { provider: string; model: string; kind: 'chat' | 'embedding' };
const key = ({ provider, model, kind }: Target) => JSON.stringify([provider, model, kind]);
export function modelPricing(raw: string | undefined) {
  try {
    const entries = catalog.parse(raw?.trim() ? JSON.parse(raw) : []);
    const prices = new Map(entries.map((p) => [key(p), p]));
    if (prices.size !== entries.length) throw new Error();
    return (target: Target, input: number, output: number) => {
      const price = prices.get(key(target));
      if (!price) return null;
      const micros = BigInt(input) * BigInt(price.input) + BigInt(output) * BigInt(price.output);
      return (micros + 500_000n) / 1_000_000n;
    };
  } catch {
    throw new Error('Invalid configuration: PROVIDER_PRICING_USD_MICROS_PER_MILLION');
  }
}
