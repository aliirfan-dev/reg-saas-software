import { z } from 'zod';
import type { RagResponse } from './rag-service.js';

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'));
const question = text(2000);
export const checkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('no_context'), question }),
  z.strictObject({
    kind: z.literal('answered'),
    question,
    contains: text(200),
    filename: text(255).optional()
  })
]);
const normalize = (s: string) => s.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ');

export function evaluateRetrieval(check: z.infer<typeof checkSchema>, result: RagResponse) {
  if (check.kind === 'no_context')
    return { expected: check, passed: result.status === 'no_context' };
  const answerMatched =
    result.status === 'answered' && normalize(result.answer).includes(normalize(check.contains));
  const sourceRank = result.sources.findIndex((s) => s.filename === check.filename) + 1 || null;
  return {
    expected: check,
    answerMatched,
    sourceRank,
    passed: answerMatched && result.sources.length > 0 && (!check.filename || sourceRank !== null)
  };
}
