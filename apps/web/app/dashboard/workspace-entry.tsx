'use client';
import { useEffect } from 'react';
import { tenantFetch } from '../../lib/tenant-fetch';
export default function WorkspaceEntry({ tenant }: { tenant: string }) {
  useEffect(() => {
    // Count rendered workspace visits only. Link prefetches must not count.
    void tenantFetch('/api/tenants/' + tenant + '/workspace-entry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }).catch(() => undefined);
  }, [tenant]);
  return null;
}
