import { z } from 'zod';

export const billingId = z.uuid();
const cents = z.number().int().min(0).max(2_147_483_647);
const cap = z.number().int().nonnegative().optional();
export const planInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  billingInterval: z.enum(['monthly', 'yearly']),
  amountCents: cents,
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
export const invoiceInput = z.strictObject({
  amountCents: cents,
  dueAt: date.optional(),
  notes: z.string().trim().max(2000).optional(),
  subscriptionId: billingId.optional()
});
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
