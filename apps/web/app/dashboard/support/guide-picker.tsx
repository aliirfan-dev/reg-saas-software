'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
export default function GuidePicker({
  tenant,
  ticket,
  options
}: {
  tenant: string;
  ticket: string;
  options: { slug: string; revision: number; title: string }[];
}) {
  const router = useRouter(),
    [pending, setPending] = useState(false),
    [result, setResult] = useState('');
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        const slug = new FormData(e.currentTarget).get('guide');
        const selected = options.find((g) => g.slug === slug);
        if (!selected || pending) return;
        setPending(true);
        setResult('');
        try {
          const r = await tenantFetch(
            '/api/tenants/' + tenant + '/support-tickets/' + ticket + '/guide',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ slug, revision: selected.revision })
            }
          );
          setResult(
            r.ok
              ? r.status === 201
                ? 'Guide linked.'
                : 'Already linked.'
              : r.status === 409
                ? 'The case or guide changed. Reload before linking.'
                : 'Unable to link this guide.'
          );
          if (r.ok) router.refresh();
        } catch {
          setResult('Could not confirm the link. Reload the case to check.');
        } finally {
          setPending(false);
        }
      }}
    >
      <label>
        Published revision
        <select name="guide" required defaultValue="">
          <option value="" disabled>
            Select a guide
          </option>
          {options.map((g) => (
            <option key={g.slug} value={g.slug}>
              {g.title} · v{g.revision} · {g.slug}
            </option>
          ))}
        </select>
      </label>
      <button disabled={pending}>{pending ? 'Linking…' : 'Link to case'}</button>
      <p role="status">{result}</p>
    </form>
  );
}
