import { it, expect } from 'vitest';
import { checkSchema, evaluateRetrieval } from './agent-evaluation.js';

const check = {
  kind: 'answered' as const,
  question: 'Where?',
  contains: 'CAFÉ North',
  filename: 'guide.txt'
};
const result = {
  status: 'answered' as const,
  answer: 'At Cafe\u0301\nNorth.',
  sources: ['other.txt', 'guide.txt'].map((filename, i) => ({
    filename,
    documentId: String(i),
    chunkId: String(i),
    distance: 0.1
  })),
  memorySources: []
};
it('requires the expected answer and reports the first exact source rank', () => {
  expect(evaluateRetrieval(check, result)).toMatchObject({
    passed: true,
    answerMatched: true,
    sourceRank: 2
  });
  expect(evaluateRetrieval({ ...check, filename: 'Guide.txt' }, result)).toMatchObject({
    passed: false,
    sourceRank: null
  });
  expect(evaluateRetrieval(check, { ...result, answer: 'Elsewhere' }).passed).toBe(false);
  expect(
    evaluateRetrieval(
      { kind: 'answered', question: 'Where?', contains: 'At' },
      { ...result, sources: [] }
    ).passed
  ).toBe(false);
});
it('distinguishes no context from a generated refusal', () => {
  const empty = { status: 'no_context', answer: null, sources: [] } as const;
  const none = { kind: 'no_context' as const, question: 'Why?' };
  expect(evaluateRetrieval(none, { ...empty, sources: [] }).passed).toBe(true);
  expect(evaluateRetrieval(check, { ...empty, sources: [] }).passed).toBe(false);
  expect(evaluateRetrieval(none, { ...result, answer: 'No context.' }).passed).toBe(false);
});
it('rejects contradictory checks and empty or oversized expectations', () => {
  for (const patch of [
    { kind: 'no_context' },
    { contains: ' ' },
    { question: '\0' },
    { question: 'x'.repeat(2001) },
    { filename: '' },
    { contains: 'x'.repeat(201) }
  ])
    expect(checkSchema.safeParse({ ...check, ...patch }).success).toBe(false);
});
