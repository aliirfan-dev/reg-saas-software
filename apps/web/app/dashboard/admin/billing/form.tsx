'use client';
import { tenantFetch } from '../../../../lib/tenant-fetch';
import { useRouter } from 'next/navigation';
import { useState, useRef, type ReactNode, type FormEvent } from 'react';

export default function BillingForm({
  path,
  method = 'POST',
  label,
  children,
  confirmPayment = false
}: {
  path: string;
  method?: 'POST' | 'PATCH';
  label: string;
  children?: ReactNode;
  confirmPayment?: boolean;
}) {
  const attempt = useRef<{ payload: string; key: string } | null>(null);
  const router = useRouter();
  const [pending, busy] = useState(false),
    [feedback, notify] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirmPayment && !window.confirm('Confirm that this payment has been received?')) return;
    const form = event.currentTarget;
    const data: Record<string, unknown> = {};
    const limits: Record<string, number> = {};
    for (const [key, value] of new FormData(form)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      if (key.startsWith('limit-')) limits[key.slice(6)] = Number(value);
      else if (['amountCents', 'graceDays'].includes(key)) data[key] = Number(value);
      else if (key === 'items') data.items = JSON.parse(value);
      else if (key === 'isActive') data[key] = value === 'true';
      else data[key] = value.trim();
    }
    if (form.elements.namedItem('limit-chatbots')) data.limits = limits;
    if (
      typeof data.amountCents === 'number' &&
      (!Number.isSafeInteger(data.amountCents) ||
        data.amountCents < 0 ||
        data.amountCents > 2147483647)
    ) {
      notify('Amount must be a whole number between 0 and 2147483647 minor units.');
      return;
    }
    if (
      data.action === 'cancel-now' &&
      !window.confirm('Cancel access for this subscription immediately?')
    )
      return;
    const payload = JSON.stringify(data);
    if (attempt.current?.payload !== payload)
      attempt.current = { payload, key: crypto.randomUUID() };
    busy(true);
    notify('');
    try {
      const response = await tenantFetch('/api/admin/' + path, {
        method,
        headers: { 'content-type': 'application/json', 'idempotency-key': attempt.current.key },
        body: payload
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || 'Unable to save');
      }
      attempt.current = null;
      notify('Saved');
      if (method === 'POST') form.reset();
      router.refresh();
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Unable to save');
    } finally {
      busy(false);
    }
  }
  return (
    <form onSubmit={submit} className="stack">
      <fieldset disabled={pending}>
        {children}
        <button>{pending ? 'Saving…' : label}</button>
      </fieldset>
      <span role="status">{feedback}</span>
    </form>
  );
}
