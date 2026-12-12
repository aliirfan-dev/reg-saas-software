import { describe, it, expect } from 'vitest';
import { modelPricing } from './model-pricing.js';

describe('receipt pricing', () => {
  const model = { provider: 'gemini', model: 'test', kind: 'chat' as const };
  const entry = { ...model, input: 500000, output: 1000000 };
  it('rounds once per receipt and never guesses prices for missing or unrelated models', () => {
    const estimate = modelPricing(JSON.stringify([entry]));
    expect(estimate(model, 1, 2)).toBe(3n);
    expect(estimate({ ...model, kind: 'embedding' }, 1, 2)).toBeNull();
    expect(estimate({ ...model, model: 'other' }, 1, 2)).toBeNull();
    expect(estimate({ ...model, provider: 'openai' }, 1, 2)).toBeNull();
    expect(modelPricing(undefined)(model, 5, 3)).toBeNull();
  });
  it('rejects invalid or ambiguous prices without disclosing the operator configuration', () => {
    for (const value of [
      'invalid',
      JSON.stringify([entry, entry]),
      JSON.stringify([{ ...entry, input: -1 }]),
      JSON.stringify([{ ...entry, output: 0.5 }]),
      JSON.stringify([{ ...entry, unknown: true }])
    ]) {
      expect(() => modelPricing(value)).toThrow(
        /^Invalid configuration: PROVIDER_PRICING_USD_MICROS_PER_MILLION$/
      );
    }
  });
});
