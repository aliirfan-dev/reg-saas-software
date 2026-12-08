'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
export default function Referrals({
  tenant,
  suggested,
  summary
}: {
  tenant: string;
  suggested?: string | undefined;
  summary: { code: string | null; attributed: boolean; referred: number };
}) {
  const [code, setCode] = useState(summary.code),
    [attributed, setAttributed] = useState(summary.attributed),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  async function update(op: string, payload: object) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const r = await tenantFetch('/api/tenants/' + tenant + '/referrals/' + op, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!r.ok) {
        setNotice('The referral could not be recorded. Check the code and existing attribution.');
        return;
      }
      const d = await r.json();
      if (op === 'issue') setCode(d.code);
      else setAttributed(true);
      setNotice('Saved.');
    } catch {
      setNotice('Unable to confirm. Reload and check your referral status.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="panel" open={suggested && !attributed ? true : undefined}>
      <summary>Workspace referrals</summary>
      <p>{summary.referred} workspaces have used your referral code.</p>
      {code ? (
        <>
          <label>
            Your shareable referral code
            <input readOnly value={code} onFocus={(e) => e.currentTarget.select()} />
          </label>
          <a href={'/register#ref=' + code}>Registration link</a>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(
                  window.location.origin + '/register#ref=' + code
                );
                setNotice('Registration link copied.');
              } catch {
                setNotice('Use the Registration link above to copy the address.');
              }
            }}
          >
            Copy registration link
          </button>
        </>
      ) : (
        <button disabled={busy} onClick={() => void update('issue', {})}>
          Create referral code
        </button>
      )}
      {attributed ? (
        <p>Referral attribution recorded.</p>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void update('claim', { code: f.get('code'), consent: f.has('consent') });
          }}
        >
          <label>
            Referred by another workspace? Enter their code
            <input required name="code" maxLength={36} defaultValue={suggested ?? ''} />
          </label>
          <label>
            <input type="checkbox" required name="consent" />I agree to record this workspace’s
            referral attribution.
          </label>
          <button disabled={busy}>Record referral</button>
        </form>
      )}
      <p role="status">{notice}</p>
    </details>
  );
}
