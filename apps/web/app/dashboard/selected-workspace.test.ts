import { expect, it } from 'vitest';
import { selectedWorkspace } from './selected-workspace';
it('resolves permissions from the selected workspace and fails closed on ambiguous requests', () => {
  const memberships = [
    { tenantId: 'one', role: 'client_owner' },
    { tenantId: 'two', role: 'client_member' }
  ];
  expect(selectedWorkspace(memberships, undefined)).toBe(memberships[0]);
  expect(selectedWorkspace(memberships, 'two')).toBe(memberships[1]);
  for (const requested of ['', 'foreign', ['one', 'two']])
    expect(selectedWorkspace(memberships, requested)).toBeUndefined();
  expect(selectedWorkspace([], undefined)).toBeUndefined();
});
