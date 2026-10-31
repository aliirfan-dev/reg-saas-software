import { describe, expect, it } from 'vitest';
import { chunkText, PlainTextExtractor, validateDocument } from './index.js';
describe('ingestion primitives', () => {
  it('validates supported local text uploads', async () => {
    validateDocument({ name: 'guide.md', contentType: 'text/markdown', size: 5 });
    expect(
      (await new PlainTextExtractor().extract(new TextEncoder().encode('hello')))[0]!.text
    ).toBe('hello');
  });
  it('rejects unsupported files and chunks source text', () => {
    expect(() =>
      validateDocument({ name: 'bad.exe', contentType: 'application/octet-stream', size: 1 })
    ).toThrow();
    expect(chunkText('a'.repeat(2000))).toHaveLength(3);
  });
});
