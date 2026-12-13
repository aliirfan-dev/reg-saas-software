'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
export type BusinessProfile = {
  business_name: string;
  industry: string | null;
  country_code: string | null;
  contact_phone: string | null;
  time_zone: string;
  revision: number;
};
export function BusinessProfileForm({
  tenant,
  initial,
  name
}: {
  tenant: string;
  initial: BusinessProfile | null;
  name: string;
}) {
  const [profile, setProfile] = useState(initial),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const router = useRouter();
  return (
    <details className="panel">
      <summary>Business profile</summary>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setNotice('');
          const f = new FormData(e.currentTarget);
          try {
            const r = await tenantFetch('/api/tenants/' + tenant + '/customer-profile', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                businessName: f.get('businessName'),
                industry: f.get('industry') || null,
                countryCode: String(f.get('countryCode') ?? '').toUpperCase() || null,
                contactPhone: f.get('contactPhone') || null,
                timeZone: f.get('timeZone'),
                revision: profile?.revision ?? 0
              })
            });
            if (r.ok) {
              setProfile(await r.json());
              setNotice('Business profile saved.');
              router.refresh();
            } else
              setNotice(
                r.status === 409
                  ? 'Another owner updated this profile. Reload to see the current version.'
                  : 'Profile unavailable. Check your country, time zone and phone format.'
              );
          } catch {
            setNotice('Could not confirm the update. Reload before retrying.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Business name
          <input
            name="businessName"
            defaultValue={profile?.business_name ?? name}
            required
            maxLength={160}
          />
        </label>
        <label>
          Industry
          <input name="industry" defaultValue={profile?.industry ?? ''} maxLength={120} />
        </label>
        <label>
          Country code (two letters)
          <input
            name="countryCode"
            defaultValue={profile?.country_code ?? ''}
            pattern="[A-Za-z]{2}"
            maxLength={2}
          />
        </label>
        <label>
          Time zone
          <input
            name="timeZone"
            defaultValue={profile?.time_zone ?? 'UTC'}
            required
            placeholder="Asia/Karachi"
          />
        </label>
        <label>
          Contact phone (international format, optional)
          <input
            type="tel"
            name="contactPhone"
            defaultValue={profile?.contact_phone ?? ''}
            placeholder="+923001234567"
          />
        </label>
        <button disabled={busy}>{busy ? 'Saving…' : 'Save business profile'}</button>
        <p role="status">{notice}</p>
      </form>
    </details>
  );
}
