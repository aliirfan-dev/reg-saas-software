export type StoredDocument = { key: string; size: number; contentType: string };
export interface PrivateObjectStorage {
  keyFor(tenantId: string, documentId: string): string;
  put(input: {
    tenantId: string;
    documentId: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<StoredDocument>;
  get(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
}
export type ExtractedText = { text: string; page?: number };
export interface DocumentExtractor {
  supports(contentType: string): boolean;
  extract(bytes: Uint8Array): Promise<ExtractedText[]>;
}
export interface EmbeddingProvider {
  embed(input: {
    model: string;
    text: string[];
    credential: string;
  }): Promise<{ vectors: number[][]; inputTokens: number }>;
}
export interface ChatProvider {
  answer(input: {
    model: string;
    credential: string;
    maxOutputTokens?: number;
    instructions: string;
    question: string;
    context: { source: string; text: string }[];
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
}
export function chunkText(text: string, size = 900, overlap = 120): string[] {
  if (
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(overlap) ||
    overlap < 0 ||
    size <= overlap
  )
    throw new RangeError('Chunk size must be positive and overlap must be smaller than size');
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const chunks: string[] = [];
  for (let start = 0; start < clean.length; start += size - overlap)
    chunks.push(clean.slice(start, start + size));
  return chunks;
}
export class UnconfiguredProviderError extends Error {
  constructor() {
    super('AI provider is not configured');
  }
}
export const supportedDocumentTypes = new Set([
  'text/plain',
  'text/markdown',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);
export function validateDocument(
  input: { name: string; contentType: string; size: number },
  maxBytes = 10 * 1024 * 1024
): void {
  if (
    !input.name.trim() ||
    !supportedDocumentTypes.has(input.contentType) ||
    input.size <= 0 ||
    input.size > maxBytes
  )
    throw new Error('Invalid document upload');
}
export class PlainTextExtractor implements DocumentExtractor {
  supports(type: string): boolean {
    return type === 'text/plain' || type === 'text/markdown';
  }
  async extract(bytes: Uint8Array): Promise<ExtractedText[]> {
    return [{ text: new TextDecoder().decode(bytes) }];
  }
}
export * from './extractors.js';
export * from './providers.js';
