export type StoredDocument = { key: string; size: number; contentType: string };
export interface PrivateObjectStorage {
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
    instructions: string;
    question: string;
    context: { source: string; text: string }[];
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
}
export function chunkText(text: string, size = 900, overlap = 120): string[] {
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
