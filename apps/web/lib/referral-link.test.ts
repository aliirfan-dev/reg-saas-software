import { describe, it, expect } from 'vitest';
import { signupDestination, referralCode } from './referral-link';
describe('referral onboarding', () => {
  const id = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
  it('carries an explicit workspace reference to the consent form', () => {
    expect(signupDestination('#ref=' + id)).toBe('/dashboard/workspace?ref=' + id);
  });
  it('rejects arbitrary redirect targets and malformed references', () => {
    for (const value of ['https://other.example', '//other.example', id + '/extra', '', null, [id]])
      expect(referralCode(value)).toBeUndefined();
    expect(signupDestination('#ref=https://other.example')).toBe('/dashboard');
  });
});
