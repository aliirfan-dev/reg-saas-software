import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PDFParse } from 'pdf-parse';
import { OfficeExtractor, PdfExtractor } from './extractors.js';
import { chunkText, PlainTextExtractor, validateDocument } from './index.js';
describe('ingestion primitives', () => {
  it('rejects invalid chunk steps and preserves valid overlaps', () => {
    for (const [size, overlap] of [
      [0, 0],
      [3, 3],
      [3, 4],
      [4, -1],
      [3.5, 1]
    ] as const)
      expect(() => chunkText('abcdef', size, overlap)).toThrow(RangeError);
    expect(chunkText('abcdef', 4, 1)).toEqual(['abcd', 'def']);
  });
  it('releases the PDF parser after extraction fails', async () => {
    const destroy = vi.spyOn(PDFParse.prototype, 'destroy');
    try {
      await expect(
        new PdfExtractor().extract(new TextEncoder().encode('invalid PDF'))
      ).rejects.toThrow();
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      destroy.mockRestore();
    }
  });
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
  it('extracts a real PDF fixture', async () => {
    const text = (await new PdfExtractor().extract(createPdf('PDF fixture knowledge')))[0]?.text;
    expect(text).toContain('PDF fixture knowledge');
  });
  it('extracts a real DOCX fixture', async () => {
    const path = fileURLToPath(
      new URL('../node_modules/mammoth/test/test-data/single-paragraph.docx', import.meta.url)
    );
    const text = (await new OfficeExtractor().extract(await readFile(path)))[0]?.text;
    expect(text?.trim().length).toBeGreaterThan(0);
  });
});

function createPdf(text: string): Uint8Array {
  const stream = `BT\n/F1 18 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let output = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(output));
    output += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) output += `${String(offset).padStart(10, '0')} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(output);
}
