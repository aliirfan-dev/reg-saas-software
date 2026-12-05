import { z } from 'zod';

export const billingId = z.uuid();
const cents = z.number().int().min(0).max(2_147_483_647);
const cap = z.number().int().nonnegative().optional();
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .refine((v) => supportedCurrencies.has(v));
const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));
const line = z.strictObject({
  description: z.string().trim().min(1).max(250),
  quantity: z.number().int().min(1).max(2_147_483_647),
  unitAmount: cents
});
export const planInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  billingInterval: z.enum(['monthly', 'yearly']),
  amountCents: cents,
  currency: currency.optional(),
  limits: z
    .strictObject({ chatbots: cap, documents: cap, storageBytes: cap, requests: cap, tokens: cap })
    .optional()
});
export const planChanges = planInput
  .partial()
  .extend({ isActive: z.boolean().optional() })
  .refine((value) => Object.keys(value).length > 0);
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const subscriptionInput = z.strictObject({
  planId: billingId,
  startsAt: date.optional(),
  endsAt: date.optional()
});
export const invoiceInput = z
  .strictObject({
    amountCents: cents,
    currency: currency.optional(),
    items: z.array(line).min(1).max(100).optional(),
    dueAt: date.optional(),
    notes: z.string().trim().max(2000).optional(),
    subscriptionId: billingId.optional()
  })
  .refine(
    (v) =>
      !v.items ||
      (!!v.currency &&
        v.items.reduce((sum, l) => sum + BigInt(l.quantity) * BigInt(l.unitAmount), 0n) ===
          BigInt(v.amountCents))
  );
export const paymentInput = z.strictObject({
  amountCents: cents.positive(),
  reference: z.string().trim().max(250).optional()
});

// Preserve a January 31 start as the last day of February instead of rolling into March.
export function nextPeriod(start: Date, interval: 'monthly' | 'yearly') {
  const end = new Date(start);
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + (interval === 'monthly' ? 1 : 12));
  const monthEnd = new Date(end);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(start.getUTCDate(), monthEnd.getUTCDate()));
  return end;
}

export function renewalPeriod(
  start: Date,
  interval: 'monthly' | 'yearly',
  originalStart: Date | null,
  priorAnchor: number | null
) {
  const end = nextPeriod(start, interval);
  // Keep a regular anniversary across clamped months. A custom initial period
  // establishes its next anniversary at the agreed end instead.
  const anchor =
    priorAnchor ??
    (originalStart && nextPeriod(originalStart, interval).getTime() === start.getTime()
      ? originalStart.getUTCDate()
      : start.getUTCDate());
  const monthEnd = new Date(end);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(anchor, monthEnd.getUTCDate()));
  return { end, anchor };
}
