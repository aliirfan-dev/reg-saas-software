import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import type { DocumentExtractor, ExtractedText } from './index.js';
export class OfficeExtractor implements DocumentExtractor {
  supports(type: string) {
    return type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  async extract(bytes: Uint8Array): Promise<ExtractedText[]> {
    const out = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    return [{ text: out.value }];
  }
}
export class PdfExtractor implements DocumentExtractor {
  supports(type: string) {
    return type === 'application/pdf';
  }
  async extract(bytes: Uint8Array): Promise<ExtractedText[]> {
    const parser = new PDFParse({ data: Buffer.from(bytes) });
    try {
      const out = await parser.getText();
      return [{ text: out.text }];
    } finally {
      await parser.destroy();
    }
  }
}
export function extractorFor(type: string, extractors: DocumentExtractor[]) {
  const found = extractors.find((e) => e.supports(type));
  if (!found) throw new Error('Unsupported document type');
  return found;
}
