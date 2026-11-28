'use client';
import { tenantFetch } from '../../../../lib/tenant-fetch';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function TenantControls({ id, status }: { id: string; status: string }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const next = status === 'suspended' ? 'active' : 'suspended';
  async function changeStatus() {
    if (!confirm(`${next === 'suspended' ? 'Suspend' : 'Activate'} this tenant?`)) return;
    setBusy(true);
    setError('');
    try {
      const response = await tenantFetch(`/api/admin/tenants/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: next })
      });
      if (!response.ok) throw new Error();
      router.refresh();
    } catch {
      setError('Unable to update tenant status.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="actions">
      <button
        className={next === 'suspended' ? 'danger' : ''}
        disabled={busy}
        onClick={changeStatus}
      >
        {busy ? 'Saving…' : next === 'suspended' ? 'Suspend tenant' : 'Activate tenant'}
      </button>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
