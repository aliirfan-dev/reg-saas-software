'use client';
import { useEffect, useRef, useState } from 'react';
type Line = { id: number; description: string; quantity: string; unitAmount: string };
const initial = (): Line => ({ id: 0, description: '', quantity: '1', unitAmount: '' });

export default function InvoiceLines() {
  const [lines, setLines] = useState<Line[]>([initial()]);
  const next = useRef(1),
    root = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    const form = root.current?.form;
    const reset = () => setLines([initial()]);
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, []);
  const set = (id: number, field: keyof Omit<Line, 'id'>, value: string) =>
    setLines((rows) => rows.map((r) => (r.id === id ? { ...r, [field]: value } : r)));
  const items = lines.map((r) => ({
    description: r.description.trim(),
    quantity: Number(r.quantity),
    unitAmount: Number(r.unitAmount)
  }));
  const total = items.reduce(
    (sum, r) =>
      sum +
      BigInt(Number.isSafeInteger(r.quantity) ? r.quantity : 0) *
        BigInt(Number.isSafeInteger(r.unitAmount) ? r.unitAmount : 0),
    0n
  );
  return (
    <fieldset ref={root} className="stack">
      <legend>Invoice items</legend>
      {lines.map((r, index) => (
        <fieldset key={r.id}>
          <legend>Item {index + 1}</legend>
          <label>
            Description
            <input
              required
              maxLength={250}
              value={r.description}
              onChange={(e) => set(r.id, 'description', e.target.value)}
            />
          </label>
          <label>
            Quantity
            <input
              type="number"
              required
              min="1"
              max="2147483647"
              step="1"
              value={r.quantity}
              onChange={(e) => set(r.id, 'quantity', e.target.value)}
            />
          </label>
          <label>
            Unit price in minor units
            <input
              type="number"
              required
              min="0"
              max="2147483647"
              step="1"
              value={r.unitAmount}
              onChange={(e) => set(r.id, 'unitAmount', e.target.value)}
            />
          </label>
          {lines.length > 1 && (
            <button
              type="button"
              onClick={() => setLines((rows) => rows.filter((line) => line.id !== r.id))}
            >
              Remove item {index + 1}
            </button>
          )}
        </fieldset>
      ))}
      {lines.length < 100 && (
        <button
          type="button"
          onClick={() => setLines([...lines, { ...initial(), id: next.current++ }])}
        >
          Add item
        </button>
      )}
      <output>Total: {String(total)} minor units</output>
      {total > 2147483647n && (
        <span role="alert">The total exceeds the maximum invoice amount.</span>
      )}
      <input type="hidden" name="items" value={JSON.stringify(items)} />
      <input type="hidden" name="amountCents" value={String(total)} />
    </fieldset>
  );
}
