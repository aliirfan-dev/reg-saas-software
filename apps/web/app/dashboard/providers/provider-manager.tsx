'use client';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
type Provider = {
  id: string;
  kind: 'chat' | 'embedding';
  provider: string;
  model: string;
  configuration: { baseUrl?: string };
  validated_at: string | null;
};
const names = ['openai', 'gemini', 'nvidia', 'openai-compatible'];
export default function ProviderManager({
  tenantId,
  initial
}: {
  tenantId: string;
  initial: Provider[];
}) {
  const [items, setItems] = useState(initial),
    [kind, setKind] = useState<'chat' | 'embedding'>('chat'),
    [provider, setProvider] = useState('openai'),
    [model, setModel] = useState(''),
    [secret, setSecret] = useState(''),
    [baseUrl, setBaseUrl] = useState(''),
    [editing, setEditing] = useState<Provider | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const call = async (path: string, method: string, body?: unknown) => {
    const init: RequestInit = {
      method,
      headers: body instanceof FormData ? {} : { 'content-type': 'application/json' }
    };
    if (body) init.body = body instanceof FormData ? body : JSON.stringify(body);
    const r = await tenantFetch(`/api/tenants/${tenantId}/${path}`, init);
    const data = await r.json().catch(() => ({}));
    if (!r.ok)
      throw new Error(
        data.error === 'NEW_CREDENTIAL_REQUIRED'
          ? 'Enter a new API key when changing the provider destination.'
          : (data.error ?? 'Request failed')
      );
    return data;
  };
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (
      !model.trim() ||
      (!editing && !secret.trim()) ||
      (provider === 'openai-compatible' && !baseUrl.trim())
    )
      return setMessage('Model, API key, and a compatible base URL when required are mandatory.');
    setBusy(true);
    try {
      const data = await call(
        editing ? `providers/${editing.id}` : 'providers',
        editing ? 'PATCH' : 'POST',
        {
          ...(editing ? {} : { kind, provider }),
          model,
          ...(secret ? { secret } : {}),
          baseUrl: baseUrl || undefined
        }
      );
      setItems(
        editing ? items.map((item) => (item.id === editing.id ? data : item)) : [data, ...items]
      );
      setSecret('');
      setEditing(null);
      setMessage('Provider configuration saved. The API key is not displayed or returned.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to save provider.');
    } finally {
      setBusy(false);
    }
  }
  async function test() {
    setBusy(true);
    try {
      await call('providers/test', 'POST', {
        kind,
        provider,
        model,
        secret,
        baseUrl: baseUrl || undefined
      });
      setMessage('Connection test succeeded.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Connection test failed.');
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    if (!confirm('Remove this provider configuration?')) return;
    try {
      await call(`providers/${id}`, 'DELETE');
      setItems(items.filter((item) => item.id !== id));
      setMessage('Provider configuration removed.');
    } catch {
      setMessage('Unable to remove provider.');
    }
  }
  function edit(item: Provider) {
    setEditing(item);
    setKind(item.kind);
    setProvider(item.provider);
    setModel(item.model);
    setBaseUrl(item.configuration.baseUrl ?? '');
    setSecret('');
    setMessage(
      'Update model, endpoint, or enter a replacement API key. The saved key remains masked.'
    );
  }
  return (
    <>
      <form className="connection-form stack" onSubmit={save}>
        <h2>{editing ? 'Edit connection' : 'Configure a connection'}</h2>
        <div className="split">
          <label>
            Capability
            <select
              disabled={!!editing || busy}
              value={kind}
              onChange={(e) => setKind(e.target.value as typeof kind)}
            >
              <option value="chat">Chat / completion</option>
              <option value="embedding">Embeddings</option>
            </select>
          </label>
          <label>
            Provider
            <select
              disabled={!!editing || busy}
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
            >
              {names.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Model ID
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="Provider model identifier"
            required
          />
        </label>
        <label>
          API key
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="off"
            placeholder={editing ? 'Leave blank to keep the saved key' : 'Enter API key'}
            required={!editing || baseUrl.trim() !== (editing.configuration.baseUrl ?? '')}
          />
        </label>
        <label>
          Custom base URL {provider === 'openai-compatible' ? '(required)' : '(optional)'}
          <input
            type="url"
            required={provider === 'openai-compatible' || Boolean(editing?.configuration.baseUrl)}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://provider.example/v1"
          />
        </label>
        <div className="actions">
          {editing && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                setEditing(null);
                setSecret('');
                setModel('');
                setBaseUrl('');
                setMessage('');
              }}
            >
              Cancel edit
            </button>
          )}
          <button disabled={busy}>{editing ? 'Update configuration' : 'Save configuration'}</button>
          <button
            type="button"
            className="secondary"
            onClick={test}
            disabled={busy || !secret || !model}
          >
            Test connection
          </button>
        </div>
      </form>
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
      <section className="panel">
        <h2>Saved configurations</h2>
        {items.length === 0 ? (
          <p>No provider has been configured. Configure chat and embeddings independently.</p>
        ) : (
          <div className="table">
            {items.map((item) => (
              <div key={item.id}>
                <span>
                  <b>
                    {item.kind} · {item.provider}
                  </b>
                  <small>{item.model} · API key saved and masked</small>
                </span>
                <button className="secondary" onClick={() => edit(item)}>
                  Edit
                </button>
                <button className="danger" onClick={() => remove(item.id)}>
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
