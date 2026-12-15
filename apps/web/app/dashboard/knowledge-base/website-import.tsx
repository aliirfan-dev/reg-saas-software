'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Page = { url: string; filename: string; text: string; links: string[] };
export default function WebsiteImport({
  tenantId,
  bots,
  refresh,
  destination
}: {
  tenantId: string;
  bots: { id: string; name: string }[];
  refresh?: () => Promise<void>;
  destination?: { id: string; name: string; url: string };
}) {
  const [pages, setPages] = useState<Page[]>([]),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [bot, setBot] = useState(''),
    [saved, setSaved] = useState<string[]>([]);
  const base = '/api/tenants/' + tenantId;
  async function preview(url: string, crawl: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice('Reading public pages...');
    setPages([]);
    setSaved([]);
    const results: Page[] = [];
    let failed = 0;
    const pending = [url];
    try {
      for (const link of pending) {
        const r = await tenantFetch(base + '/website/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: link, authorized: true })
        });
        if (!r.ok) {
          failed++;
          if (r.status === 429) {
            setNotice('Website request limit reached. Try again later.');
            return;
          }
          continue;
        }
        const item: Page = await r.json();
        if (!results.some((p) => p.url === item.url)) results.push(item);
        if (crawl && link === url) pending.push(...item.links.slice(0, 4));
      }
      setNotice(
        results.length
          ? results.length +
              ' pages ready for review. ' +
              (failed ? failed + ' pages could not be read.' : '')
          : 'No readable HTML. Use a public HTTPS address without credentials, a query or a fragment.'
      );
    } catch {
      setNotice('Connection interrupted. Review any pages already loaded.');
    } finally {
      setPages(results);
      setBusy(false);
    }
  }
  async function save(page: Page) {
    if (busy || saved.includes(page.url)) return;
    setBusy(true);
    setNotice('Uploading selected page...');
    const form = new FormData();
    form.set(
      'file',
      new File(['Source: ' + page.url + '\n\n' + page.text], page.filename, { type: 'text/plain' })
    );
    const target = destination?.id ?? bot;
    if (target) form.set('chatbotId', target);
    try {
      const r = await tenantFetch(base + '/documents', { method: 'POST', body: form });
      const data = await r.json();
      if (!r.ok) {
        setNotice(
          r.status === 429
            ? 'Check workspace limits and retry later.'
            : 'Import failed. Check the document list before retrying.'
        );
        return;
      }
      setSaved((prev) => [...prev, page.url]);
      setNotice(
        data.error
          ? 'Saved but the worker is unavailable. Check document status.'
          : destination
            ? 'Queued for indexing. Check the knowledge base.'
            : 'Queued for indexing. Check document status below.'
      );
      try {
        await refresh?.();
      } catch {
        setNotice('Saved. Reload to check indexing status.');
      }
    } catch {
      setNotice('Unable to confirm import. Check documents before retrying.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel stack" id="website-import">
      <h2>Import website text</h2>
      {destination && (
        <p>
          Destination: {destination.name}. Select only public pages you are authorized to import.
        </p>
      )}
      <p>
        Review public HTML before indexing. Scripts are not run. Check for private text or
        misleading instructions. Each imported page uses document capacity and may incur embedding
        costs.
      </p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void preview(String(f.get('url')), f.has('crawl'));
        }}
      >
        <label>
          Public HTTPS page
          <input
            type="url"
            name="url"
            defaultValue={destination?.url}
            readOnly={!!destination}
            required
            maxLength={1024}
            pattern="https://.+"
            placeholder="https://example.com/help"
          />
        </label>
        <label>
          <input type="checkbox" name="crawl" /> Also preview up to four links on the same site
        </label>
        <label>
          <input required type="checkbox" name="authorized" /> I have permission to read and index
          these pages.
        </label>
        <button disabled={busy}>Preview website</button>
      </form>
      <p role="status">{notice}</p>
      {!destination && pages.length > 0 && (
        <label>
          Destination for selected pages
          <select disabled={busy} value={bot} onChange={(e) => setBot(e.target.value)}>
            <option value="">All workspace assistants</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {pages.map((p) => (
        <article key={p.url} className="stack" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <strong>{p.url}</strong>
          <textarea readOnly rows={6} value={p.text} aria-label={'Text from ' + p.url} />
          <button disabled={busy || saved.includes(p.url)} onClick={() => save(p)}>
            {saved.includes(p.url) ? 'Page saved' : 'Import this page'}
          </button>
        </article>
      ))}
    </section>
  );
}
