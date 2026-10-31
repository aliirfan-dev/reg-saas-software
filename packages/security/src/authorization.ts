import type { TenantRole } from '@rag/shared';

export type AuthenticatedPrincipal = {
  userId: string;
  isSuperAdmin: boolean;
  accountStatus: 'active' | 'suspended';
  memberships: ReadonlyMap<string, TenantRole>;
};

export type TenantAccess = { tenantId: string; userId: string; role: TenantRole | 'super_admin' };

export function authorizeTenant(
  principal: AuthenticatedPrincipal,
  tenantId: string,
  required: readonly TenantRole[] = []
): TenantAccess {
  if (principal.accountStatus !== 'active') throw new AuthorizationError('ACCOUNT_SUSPENDED');
  if (principal.isSuperAdmin) return { tenantId, userId: principal.userId, role: 'super_admin' };
  const role = principal.memberships.get(tenantId);
  if (!role) throw new AuthorizationError('TENANT_ACCESS_DENIED');
  if (required.length > 0 && !required.includes(role))
    throw new AuthorizationError('INSUFFICIENT_ROLE');
  return { tenantId, userId: principal.userId, role };
}

export class AuthorizationError extends Error {
  constructor(
    public readonly code: 'ACCOUNT_SUSPENDED' | 'TENANT_ACCESS_DENIED' | 'INSUFFICIENT_ROLE'
  ) {
    super(code);
  }
}
