import { z } from 'zod';

export const TenantRoleSchema = z.enum(['client_owner', 'client_member']);
export type TenantRole = z.infer<typeof TenantRoleSchema>;

export const AccountStatusSchema = z.enum(['active', 'suspended']);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

export const TenantStatusSchema = z.enum([
  'trial',
  'active',
  'past_due',
  'grace_period',
  'suspended',
  'cancelled',
  'deleting'
]);
export type TenantStatus = z.infer<typeof TenantStatusSchema>;

export const CredentialKindSchema = z.enum(['chat', 'embedding']);
export type CredentialKind = z.infer<typeof CredentialKindSchema>;

export const UuidSchema = z.string().uuid();
export const EmailSchema = z.string().trim().toLowerCase().email().max(320);
