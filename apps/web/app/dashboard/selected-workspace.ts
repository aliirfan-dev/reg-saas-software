type Membership = { tenantId: string; role: string };
// Never fall back to another workspace when the selected membership is unavailable.
export function selectedWorkspace(
  memberships: Membership[],
  tenant: string | string[] | undefined
) {
  return tenant === undefined ? memberships[0] : memberships.find((m) => m.tenantId === tenant);
}
