import { describe, it, expect } from 'vitest';
import { renewalPeriod } from '../billing-input.js';

describe('UTC manual renewal periods', () => {
  it('restores the January anniversary after a short February', () => {
    const result = renewalPeriod(
      new Date('2025-02-28T12:30:00Z'),
      'monthly',
      new Date('2025-01-31T12:30:00Z'),
      null
    );
    expect(result.anchor).toBe(31);
    expect(result.end.toISOString()).toBe('2025-03-31T12:30:00.000Z');
  });
  it('uses the end of a custom first period for the next anniversary', () => {
    expect(
      renewalPeriod(
        new Date('2025-11-30T00:00:00Z'),
        'monthly',
        new Date('2025-11-02T00:00:00Z'),
        null
      ).end.toISOString()
    ).toBe('2025-12-30T00:00:00.000Z');
  });
  it('restores a leap-year anniversary from a pinned renewal day', () => {
    expect(
      renewalPeriod(
        new Date('2027-02-28T00:00:00Z'),
        'yearly',
        new Date('2026-02-28T00:00:00Z'),
        29
      ).end.toISOString()
    ).toBe('2028-02-29T00:00:00.000Z');
  });
});
