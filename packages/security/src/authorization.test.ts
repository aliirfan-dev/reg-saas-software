import { describe, expect, it } from 'vitest';
import { AuthorizationError, authorizeTenant } from './authorization.js';

const tenantA = '11111111-1111-4111-8111-111111111111';
const tenantB = '22222222-2222-4222-8222-222222222222';
const principal = {
  userId: '33333333-3333-4333-8333-333333333333',
  isSuperAdmin: false,
  accountStatus: 'active' as const,
  memberships: new Map([[tenantA, 'client_owner' as const]])
};

describe('tenant authorization', () => {
  it('fails closed when Client A requests Client B', () => {
    expect(() => authorizeTenant(principal, tenantB)).toThrow(
      new AuthorizationError('TENANT_ACCESS_DENIED')
    );
  });

  it('does not allow members to perform owner-only actions', () => {
    const member = { ...principal, memberships: new Map([[tenantA, 'client_member' as const]]) };
    expect(() => authorizeTenant(member, tenantA, ['client_owner'])).toThrow(
      new AuthorizationError('INSUFFICIENT_ROLE')
    );
  });

  it('rejects suspended accounts even with valid membership', () => {
    expect(() => authorizeTenant({ ...principal, accountStatus: 'suspended' }, tenantA)).toThrow(
      new AuthorizationError('ACCOUNT_SUSPENDED')
    );
  });
});
