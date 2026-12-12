'use client';
import Link from 'next/link';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
type Bot = {
  id: string;
  name: string;
  welcome_message: string;
  language: string;
  instructions: string;
  response_style: string;
  chat_provider_credential_id: string | null;
  public_id: string;
  allowed_domains: string[];
  is_active: boolean;
  workspace_memory_enabled: boolean;
  personal_memory_enabled: boolean;
  auto_memory_capture_enabled: boolean;
};
type ChatProviderOption = { id: string; provider: string; model: string };
export default function BotManager({
  tenantId,
  initialBots,
  chatProviders,
  canPublish,
  publicRuntimeApi
}: {
  tenantId: string;
  initialBots: Bot[];
  chatProviders: ChatProviderOption[];
  canPublish: boolean;
  publicRuntimeApi: string | undefined;
}) {
  const [bots, setBots] = useState(initialBots);
  const [name, setName] = useState('');
  const [welcome, setWelcome] = useState('How can I help you today?');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedWidget, setSelectedWidget] = useState<Bot | null>(null);
  const [domains, setDomains] = useState('');
  const [editingBot, setEditingBot] = useState<Bot | null>(null);
  const [editName, setEditName] = useState('');
  const [editWelcome, setEditWelcome] = useState('');
  const [editLanguage, setEditLanguage] = useState('');
  const [editResponseStyle, setEditResponseStyle] = useState('professional');
  const [editChatProviderCredentialId, setEditChatProviderCredentialId] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const router = useRouter();
  async function call(path: string, method: string, body?: unknown) {
    const init: RequestInit = {
      method,
      headers: { 'content-type': 'application/json' }
    };
    if (body) init.body = JSON.stringify(body);
    const r = await tenantFetch(`/api/tenants/${tenantId}/chatbots${path}`, init);
    if (!r.ok) throw new Error();
    return r.status === 204 ? null : r.json();
  }
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const b = await call('', 'POST', { name, welcomeMessage: welcome });
      setBots([...bots, b]);
      setName('');
    } catch {
      setError('Unable to save chatbot.');
    }
  }
  const [copying, setCopying] = useState(false);
  async function duplicate(b: Bot) {
    if (copying) return;
    setCopying(true);
    setError('');
    setNotice('');
    try {
      const next = await call('', 'POST', {
        name: b.name.slice(0, 113) + ' (copy)',
        welcomeMessage: b.welcome_message,
        language: b.language,
        instructions: b.instructions,
        responseStyle: b.response_style
      });
      setBots((rows) => [next, ...rows]);
      setNotice(
        'Assistant settings copied. Connect knowledge and enable the new assistant when ready.'
      );
    } catch {
      setError('Unable to duplicate this assistant. Check your chatbot allowance.');
    } finally {
      setCopying(false);
    }
  }
  function openSettingsEditor(bot: Bot) {
    setError('');
    setNotice('');
    setEditingBot(bot);
    setEditName(bot.name);
    setEditWelcome(bot.welcome_message);
    setEditLanguage(bot.language);
    setEditResponseStyle(bot.response_style);
    setEditChatProviderCredentialId(bot.chat_provider_credential_id ?? '');
  }
  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!editingBot || savingSettings) return;
    setSavingSettings(true);
    setError('');
    setNotice('');
    try {
      const updated = (await call('/' + editingBot.id, 'PATCH', {
        name: editName.trim(),
        welcomeMessage: editWelcome.trim(),
        language: editLanguage.trim(),
        responseStyle: editResponseStyle,
        chatProviderCredentialId: editChatProviderCredentialId || null
      })) as Partial<Bot>;
      setBots((rows) =>
        rows.map((bot) => (bot.id === editingBot.id ? { ...bot, ...updated } : bot))
      );
      setEditingBot(null);
      setNotice('Assistant settings saved.');
    } catch {
      setError('Unable to save assistant settings. Review the values and try again.');
    } finally {
      setSavingSettings(false);
    }
  }
  async function toggle(b: Bot) {
    try {
      const u = await call(`/${b.id}`, 'PATCH', { isActive: !b.is_active });
      setBots(bots.map((x) => (x.id === b.id ? { ...x, ...u } : x)));
      router.refresh();
    } catch {
      setError('Unable to update chatbot.');
    }
  }
  async function toggleMemory(b: Bot, scope: 'workspace' | 'personal' | 'automatic') {
    const field =
      scope === 'workspace'
        ? 'workspaceMemoryEnabled'
        : scope === 'personal'
          ? 'personalMemoryEnabled'
          : 'autoMemoryCaptureEnabled';
    const column =
      scope === 'workspace'
        ? 'workspace_memory_enabled'
        : scope === 'personal'
          ? 'personal_memory_enabled'
          : 'auto_memory_capture_enabled';
    try {
      const updated = await call(`/${b.id}`, 'PATCH', {
        [field]: !b[column]
      });
      setBots((rows) => rows.map((item) => (item.id === b.id ? { ...item, ...updated } : item)));
      setNotice(
        `${scope === 'automatic' ? 'Opt-in memory extraction' : scope === 'workspace' ? 'Workspace memory' : 'Personal memory'} ${!b[column] ? 'enabled' : 'disabled'} for ${b.name}.`
      );
    } catch {
      setError('Unable to update chatbot memory settings.');
    }
  }
  function openWidgetSettings(b: Bot) {
    setError('');
    setNotice('');
    setSelectedWidget(b);
    setDomains((b.allowed_domains ?? []).join('\n'));
  }
  async function saveWidgetSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedWidget) return;
    const allowedDomains = domains
      .split(/[\n,]/)
      .map((domain) => domain.trim())
      .filter(Boolean);
    try {
      for (const domain of allowedDomains) {
        const parsed = new URL(domain);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== domain)
          throw new Error('Use complete origins, for example https://www.example.com.');
      }
      const updated = await call(`/${selectedWidget.id}`, 'PATCH', { allowedDomains });
      const next = { ...selectedWidget, ...updated } as Bot;
      setBots(bots.map((bot) => (bot.id === next.id ? next : bot)));
      setSelectedWidget(next);
      setNotice('Allowed domains saved.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to save allowed domains.');
    }
  }
  async function copySnippet() {
    if (!selectedWidget || !publicRuntimeApi) return;
    const widgetUrl = `${window.location.origin}/widget.js`;
    const snippet = `<script src="${widgetUrl}" data-bot="${selectedWidget.public_id}" data-api="${publicRuntimeApi}"></script>`;
    try {
      await navigator.clipboard.writeText(snippet);
      setNotice('Embed snippet copied.');
    } catch {
      setError('Clipboard access was blocked. Copy the snippet from the field below.');
    }
  }
  async function remove(b: Bot) {
    if (!confirm(`Delete ${b.name}?`)) return;
    try {
      await call(`/${b.id}`, 'DELETE');
      setBots(bots.filter((x) => x.id !== b.id));
    } catch {
      setError('Unable to delete chatbot.');
    }
  }
  return (
    <>
      <form className="botform" onSubmit={create}>
        <label>
          Chatbot name
          <input
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Chatbot name"
          />
        </label>
        <label>
          Welcome message
          <input
            required
            maxLength={500}
            value={welcome}
            onChange={(e) => setWelcome(e.target.value)}
            placeholder="Welcome message"
          />
        </label>
        <button>Create chatbot</button>
      </form>
      {!selectedWidget && notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {bots.length === 0 ? (
        <section className="panel">
          <h2>No chatbots yet</h2>
          <p>
            Create a chatbot to define its greeting and instructions. Provider configuration is
            required before testing real responses.
          </p>
        </section>
      ) : (
        <div className="table">
          {bots.map((b) => (
            <div key={b.id}>
              <span>
                <b>{b.name}</b>
                <small>
                  {b.language} · {b.response_style} · {b.is_active ? 'Active' : 'Disabled'}
                </small>
              </span>
              <section className="actions">
                <button onClick={() => toggle(b)}>{b.is_active ? 'Disable' : 'Enable'}</button>
                {canPublish && (
                  <button type="button" onClick={() => openSettingsEditor(b)}>
                    Edit settings
                  </button>
                )}
                {canPublish && (
                  <button disabled={copying} onClick={() => void duplicate(b)}>
                    Duplicate settings
                  </button>
                )}
                {canPublish && (
                  <Link href={`/dashboard/chatbots/${b.id}/instructions`}>Instructions</Link>
                )}
                {canPublish && (
                  <button onClick={() => void toggleMemory(b, 'workspace')}>
                    Workspace memory: {b.workspace_memory_enabled ? 'On' : 'Off'}
                  </button>
                )}
                {canPublish && (
                  <button onClick={() => void toggleMemory(b, 'personal')}>
                    Personal memory: {b.personal_memory_enabled ? 'On' : 'Off'}
                  </button>
                )}
                {canPublish && (
                  <button onClick={() => void toggleMemory(b, 'automatic')}>
                    Opt-in extraction: {b.auto_memory_capture_enabled ? 'On' : 'Off'}
                  </button>
                )}
                <Link href={`/dashboard/chatbots/${b.id}/diagnostics`}>Diagnostics</Link>
                <button onClick={() => openWidgetSettings(b)}>Widget settings</button>
                <button className="danger" onClick={() => remove(b)}>
                  Delete
                </button>
              </section>
            </div>
          ))}
        </div>
      )}
      {editingBot && (
        <section className="panel" aria-labelledby="assistant-settings-title">
          <h2 id="assistant-settings-title">Edit assistant - {editingBot.name}</h2>
          <p>
            These changes save to this workspace assistant. Instructions have their own versioned
            editor.
          </p>
          <form className="botform" onSubmit={saveSettings}>
            <label>
              Assistant name
              <input
                required
                maxLength={120}
                value={editName}
                onChange={(event) => setEditName(event.target.value)}
              />
            </label>
            <label>
              Welcome message
              <input
                required
                maxLength={500}
                value={editWelcome}
                onChange={(event) => setEditWelcome(event.target.value)}
              />
            </label>
            <label>
              Language identifier
              <input
                required
                maxLength={32}
                value={editLanguage}
                onChange={(event) => setEditLanguage(event.target.value)}
              />
            </label>
            <label>
              Response style
              <select
                name="responseStyle"
                value={editResponseStyle}
                onChange={(event) => setEditResponseStyle(event.target.value)}
              >
                <option value="professional">Professional</option>
                <option value="concise">Concise</option>
                <option value="friendly">Friendly</option>
                <option value="technical">Technical</option>
              </select>
            </label>
            <label>
              Chat provider and model
              <select
                name="chatProviderCredentialId"
                value={editChatProviderCredentialId}
                onChange={(event) => setEditChatProviderCredentialId(event.target.value)}
              >
                <option value="">Use workspace default</option>
                {chatProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.provider} · {provider.model}
                  </option>
                ))}
              </select>
            </label>
            {chatProviders.length === 0 && (
              <p>No chat provider is configured yet. Add one in AI providers to assign it here.</p>
            )}
            <div className="inline-actions">
              <button
                type="submit"
                disabled={
                  savingSettings || !editName.trim() || !editWelcome.trim() || !editLanguage.trim()
                }
              >
                {savingSettings ? 'Saving...' : 'Save assistant settings'}
              </button>
              <button type="button" disabled={savingSettings} onClick={() => setEditingBot(null)}>
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
      {selectedWidget && (
        <section className="panel widget-settings">
          <h2>Public widget · {selectedWidget.name}</h2>
          <p>
            Only the exact origins below can load this active chatbot. Add your local site as its
            full origin during development.
          </p>
          <form className="botform" onSubmit={saveWidgetSettings}>
            <textarea
              aria-label="Allowed website origins"
              value={domains}
              onChange={(e) => setDomains(e.target.value)}
              placeholder={'https://www.example.com\nhttp://localhost:3000'}
              rows={4}
            />
            <button>Save allowed domains</button>
          </form>
          <p>
            {selectedWidget.is_active
              ? 'The public runtime is enabled.'
              : 'Enable this chatbot before the public runtime can respond.'}
          </p>
          {publicRuntimeApi ? (
            <>
              <p>Paste this before your site&apos;s closing body tag:</p>
              <code className="embed-snippet">{`<script src="${typeof window === 'undefined' ? '/widget.js' : `${window.location.origin}/widget.js`}" data-bot="${selectedWidget.public_id}" data-api="${publicRuntimeApi}"></script>`}</code>
              <button onClick={copySnippet}>Copy installation snippet</button>
            </>
          ) : (
            <p className="error" role="alert">
              Public API URL is not configured for this deployment.
            </p>
          )}
          {notice && (
            <p className="success" role="status">
              {notice}
            </p>
          )}
        </section>
      )}
    </>
  );
}
