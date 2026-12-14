'use client';
import WidgetCheck from './widget-check';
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
  archived_at: string | null;
  workspace_memory_enabled: boolean;
  personal_memory_enabled: boolean;
  auto_memory_capture_enabled: boolean;
};
type ChatProviderOption = { id: string; provider: string; model: string };
const templates = [
  {
    title: 'Customer support',
    responseStyle: 'friendly',
    instructions:
      'Give one actionable answer at a time. Use the documented procedures. Ask a clarifying question when the issue is ambiguous. If the information is missing, say so and recommend contacting support. Never claim a ticket was created.'
  },
  {
    title: 'Technical specialist',
    responseStyle: 'technical',
    instructions:
      'Explain prerequisites, ordered steps and verification checks using the provided technical documentation. Distinguish documented behavior from unknowns. Do not invent parameters, commands or versions.'
  },
  {
    title: 'Policy research',
    responseStyle: 'concise',
    instructions:
      'Answer from policy text only. Identify applicable conditions and exceptions. Note conflicting or insufficient evidence and ask for clarification instead of guessing.'
  }
];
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
  const [templateIndex, setTemplateIndex] = useState('');
  const template = templateIndex === '' ? undefined : templates[Number(templateIndex)];
  const [creating, setCreating] = useState(false);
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
    if (!r.ok) throw new Error(r.status === 409 ? 'CONFLICT' : 'REQUEST_REJECTED');
    return r.status === 204 ? null : r.json();
  }
  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    setNotice('');
    setError('');
    try {
      const b = await call('', 'POST', {
        name,
        welcomeMessage: welcome,
        ...(template
          ? { instructions: template.instructions, responseStyle: template.responseStyle }
          : {})
      });
      setBots((rows) => [b, ...rows]);
      setName('');
      setTemplateIndex('');
      setSelectedWidget(null);
      setNotice('Assistant created. Review the settings and connect knowledge before enabling it.');
    } catch {
      setError('Unable to save chatbot. Check its name, welcome message and workspace allowance.');
    } finally {
      setCreating(false);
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
        responseStyle: b.response_style,
        chatProviderCredentialId: b.chat_provider_credential_id
      });
      setBots((rows) => [next, ...rows]);
      setNotice(
        'Instructions, greeting, language, response style and model copied. Knowledge assignments, memory, workflow and public access were not copied.'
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
  const [changing, setChanging] = useState(false);
  async function archive(b: Bot) {
    const archived = !b.archived_at;
    if (
      changing ||
      (archived &&
        !confirm(
          'Archive this assistant? Public access and workflow permission will stop. History and knowledge will be retained.'
        ))
    )
      return;
    setChanging(true);
    setError('');
    setNotice('');
    try {
      const update = await call('/' + b.id, 'PATCH', { archived });
      setBots((rows) => rows.map((row) => (row.id === b.id ? { ...row, ...update } : row)));
      if (editingBot?.id === b.id) setEditingBot(null);
      if (selectedWidget?.id === b.id) setSelectedWidget(null);
      setNotice(
        archived
          ? 'Assistant archived.'
          : 'Assistant restored. Review its settings before enabling it. Workflow access remains off.'
      );
      router.refresh();
    } catch {
      setError('Unable to change archive status. Refresh and try again.');
    } finally {
      setChanging(false);
    }
  }
  async function toggle(b: Bot) {
    setChanging(true);
    setNotice('');
    setError('');
    try {
      const u = await call(`/${b.id}`, 'PATCH', { isActive: !b.is_active });
      setBots((rows) => rows.map((x) => (x.id === b.id ? { ...x, ...u } : x)));
      if (selectedWidget?.id === b.id) setSelectedWidget({ ...b, ...u });
      router.refresh();
    } catch {
      setError('Unable to update chatbot.');
    } finally {
      setChanging(false);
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
    if (
      changing ||
      !confirm(
        `Delete ${b.name}, its revisions, drafts and associated memories? Archive instead to preserve history.`
      )
    )
      return;
    setChanging(true);
    setError('');
    setNotice('');
    try {
      await call(`/${b.id}`, 'DELETE');
      setBots((rows) => rows.filter((x) => x.id !== b.id));
      if (editingBot?.id === b.id) setEditingBot(null);
      if (selectedWidget?.id === b.id) setSelectedWidget(null);
      setNotice('Assistant deleted.');
    } catch (error) {
      setError(
        error instanceof Error && error.message === 'CONFLICT'
          ? 'This assistant has linked knowledge or conversations. Archive it to retain them privately.'
          : 'Unable to delete chatbot.'
      );
    } finally {
      setChanging(false);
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
        {canPublish && (
          <label>
            Starting instructions
            <select
              name="assistantTemplate"
              value={templateIndex}
              onChange={(event) => setTemplateIndex(event.target.value)}
            >
              <option value="">Blank assistant</option>
              {templates.map((entry, i) => (
                <option key={entry.title} value={i}>
                  {entry.title}
                </option>
              ))}
            </select>
            {template && <small>{template.instructions}</small>}
          </label>
        )}
        <button disabled={creating || !name.trim() || !welcome.trim()}>
          {creating ? 'Creating…' : 'Create chatbot'}
        </button>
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
                  {b.language} · {b.response_style} ·{' '}
                  {b.archived_at ? 'Archived' : b.is_active ? 'Active' : 'Disabled'}
                </small>
              </span>
              <section className="actions">
                {canPublish && (
                  <button
                    disabled={changing || savingSettings}
                    className="secondary"
                    onClick={() => void archive(b)}
                  >
                    {b.archived_at ? 'Restore assistant' : 'Archive assistant'}
                  </button>
                )}
                {!b.archived_at && (
                  <>
                    {canPublish && (
                      <button disabled={changing} onClick={() => toggle(b)}>
                        {b.is_active ? 'Disable' : 'Enable'}
                      </button>
                    )}
                    {b.is_active && (
                      <Link href={`/dashboard/playground?chatbot=${b.id}&tenant=${tenantId}`}>
                        Test assistant
                      </Link>
                    )}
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
                      <Link href={`/dashboard/chatbots/${b.id}/instructions?tenant=${tenantId}`}>
                        Instructions
                      </Link>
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
                    {canPublish && (
                      <button onClick={() => openWidgetSettings(b)}>Widget settings</button>
                    )}
                    {canPublish && (
                      <button className="danger" disabled={changing} onClick={() => remove(b)}>
                        Delete
                      </button>
                    )}
                  </>
                )}
                <Link href={`/dashboard/chatbots/${b.id}/diagnostics?tenant=${tenantId}`}>
                  Diagnostics
                </Link>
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
              {selectedWidget.is_active && selectedWidget.allowed_domains.length > 0 && (
                <WidgetCheck
                  key={JSON.stringify([selectedWidget.id, selectedWidget.allowed_domains])}
                  tenantId={tenantId}
                  botId={selectedWidget.id}
                  origins={selectedWidget.allowed_domains}
                />
              )}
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
