'use client';
import { useState } from 'react';
import WebsiteImport from '../knowledge-base/website-import';
import Link from 'next/link';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Demo = { id: string; title: string; status: string; website: string; expires_at: string };
type Offer = {
  title: string;
  welcome: string;
  website: string;
  converted: boolean;
  chatbotId: string | null;
};
export default function Manager({
  tenant,
  initial,
  leads
}: {
  tenant: string;
  initial: Demo[];
  leads: { id: string; email: string | null }[];
}) {
  const [rows, setRows] = useState(initial),
    [key, setKey] = useState(''),
    [entered, setEntered] = useState(''),
    [preview, setPreview] = useState<Offer | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState('');
  const base = '/api/tenants/' + tenant + '/demos';
  async function call(path: string, data?: unknown) {
    const r = await tenantFetch(
      base + path,
      data === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(data)
          }
    );
    if (!r.ok) {
      const e = await r.json().catch(() => ({}));
      throw new Error(
        e.error === 'OFFER_UNAVAILABLE'
          ? 'Demo unavailable. Verify your email in the receiving workspace and check the code and expiry.'
          : e.error === 'WEBSITE_UNAVAILABLE'
            ? 'Unable to read a public HTTPS page with an HTML title.'
            : e.error === 'PLAN_LIMIT_EXCEEDED'
              ? 'Your current plan does not allow another assistant.'
              : 'Request failed. Check the details and try again.'
      );
    }
    return r.json();
  }
  async function run(f: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await f();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <section className="panel">
        <h2>Prepare a preview</h2>
        {leads.some((l) => l.email) ? (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void run(async () => {
                const d = await call('/create', {
                  leadId: f.get('lead'),
                  website: f.get('website'),
                  days: Number(f.get('days')),
                  consent: f.has('consent')
                });
                setKey(d.code);
                setRows(await call(''));
                setMessage('Demo created. Share the code privately with the prospect.');
              });
            }}
          >
            <label>
              Consenting lead
              <select required name="lead">
                {leads
                  .filter((l) => l.email)
                  .map((l) => (
                    <option value={l.id} key={l.id}>
                      {l.email}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Public HTTPS page
              <input required name="website" type="url" maxLength={1024} />
            </label>
            <label>
              Days until expiry
              <input name="days" type="number" min="1" max="30" defaultValue="7" required />
            </label>
            <label>
              <input type="checkbox" name="consent" required /> The prospect authorized reading this
              public page for their demo.
            </label>
            <button disabled={busy}>Create demo</button>
          </form>
        ) : (
          <p>
            A lead with a consented email address is required.{' '}
            <Link href="/dashboard/leads">Open leads</Link>
          </p>
        )}
        {key && (
          <label>
            One-time display of the access code
            <input readOnly value={key} onFocus={(e) => e.currentTarget.select()} />
          </label>
        )}
      </section>
      <section className="panel">
        <h2>Issued demos</h2>
        {!rows.length && <p>No demos issued.</p>}
        {rows.map((d) => (
          <article key={d.id}>
            <h3>{d.title}</h3>
            <p>
              {d.status} · expires {new Date(d.expires_at).toISOString().slice(0, 10)}
            </p>
            {(d.status === 'ready'
              ? ['renew', 'revoke']
              : ['expired', 'revoked'].includes(d.status)
                ? ['purge']
                : []
            ).map((action) => (
              <button
                key={action}
                disabled={busy}
                onClick={() => {
                  if (confirm(action + ' this demo?'))
                    void run(async () => {
                      await call('/manage', { action, id: d.id });
                      setRows(await call(''));
                      setMessage('Demo updated.');
                    });
                }}
              >
                {action === 'renew'
                  ? 'Renew for 7 days'
                  : action === 'revoke'
                    ? 'Revoke'
                    : 'Delete preview'}
              </button>
            ))}
          </article>
        ))}
      </section>
      <section className="panel">
        <h2>Redeem a demo</h2>
        <p>
          Sign in as the owner of your own workspace and verify the email address that received the
          code.
        </p>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () =>
              setPreview(await call('/offer', { action: 'preview', code: entered }))
            );
          }}
        >
          <label>
            Demo code
            <input
              type="password"
              required
              value={entered}
              disabled={busy}
              maxLength={43}
              onChange={(e) => {
                setEntered(e.target.value);
                setPreview(null);
              }}
            />
          </label>
          <button disabled={busy}>Preview assistant</button>
        </form>
        {preview && (
          <article>
            <h3>{preview.title}</h3>
            <p>{preview.website}</p>
            <p>{preview.welcome}</p>
            {preview.converted ? (
              <>
                <Link href={'/dashboard/chatbots?tenant=' + tenant}>Manage assistant</Link>
                {preview.chatbotId && (
                  <WebsiteImport
                    key={preview.chatbotId}
                    tenantId={tenant}
                    bots={[]}
                    destination={{
                      id: preview.chatbotId,
                      name: preview.title,
                      url: preview.website
                    }}
                  />
                )}
                <Link href={'/dashboard/knowledge-base?tenant=' + tenant}>
                  Check document status
                </Link>
              </>
            ) : (
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setPreview(await call('/offer', { action: 'convert', code: entered }));
                    setMessage(
                      'Assistant created in your workspace. Connect knowledge before enabling it.'
                    );
                  })
                }
              >
                Create assistant in this workspace
              </button>
            )}
          </article>
        )}
      </section>
    </>
  );
}
