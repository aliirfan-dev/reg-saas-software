'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
import type { Article } from './page';
export default function Editor({ article }: { article: Article | undefined }) {
  const router = useRouter(),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  return (
    <form
      className="panel stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fields = Object.fromEntries(new FormData(e.currentTarget));
        if (
          fields.state !== 'draft' &&
          !window.confirm(
            fields.state === 'published'
              ? 'Publish this revision to customers and authorized agents?'
              : 'Withdraw this article from customer and agent access?'
          )
        )
          return;
        setBusy(true);
        setNotice('');
        try {
          const r = await tenantFetch('/api/admin/product-knowledge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...fields, revision: article?.revision ?? 0 })
          });
          if (!r.ok) {
            setNotice(
              r.status === 409
                ? 'An article revision already exists. Reload to see the latest version.'
                : 'Unable to save this revision.'
            );
            return;
          }
          setNotice('Revision saved.');
          router.push(
            '/dashboard/product-knowledge?edit=1&slug=' + encodeURIComponent(String(fields.slug))
          );
          router.refresh();
        } catch {
          setNotice('Unable to confirm. Check revision history before retrying.');
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{article ? 'Revise article' : 'Create article'}</h2>
      <label>
        Article identifier
        <input
          required
          name="slug"
          readOnly={!!article}
          defaultValue={article?.slug}
          pattern="[a-z0-9][a-z0-9\-]{0,79}"
          maxLength={80}
        />
      </label>
      <label>
        Title
        <input required name="title" maxLength={160} defaultValue={article?.title} />
      </label>
      <label>
        Category
        <select name="category" defaultValue={article?.category ?? 'guide'}>
          {['feature', 'guide', 'troubleshooting', 'integration', 'policy', 'release'].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      <label>
        Article text
        <textarea name="body" required maxLength={20000} rows={9} defaultValue={article?.body} />
      </label>
      <label>
        Publication action
        <select name="state" defaultValue="draft">
          <option value="draft">Save draft</option>
          <option value="published">Publish this version</option>
          {article && <option value="withdrawn">Withdraw article</option>}
        </select>
      </label>
      <button disabled={busy}>Save revision</button>
      <p role="status">{notice}</p>
    </form>
  );
}
