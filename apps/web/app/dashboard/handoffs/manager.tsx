'use client';
import { PageIntro } from '../page-intro';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
type Handoff = {
  id: string;
  conversation_id: string;
  assigned_to: string | null;
  status: string;
  internal_notes: string;
  resolved_at: string | null;
  created_at: string;
};
type Member = { user_id: string; email: string; status: string };
type Conversation = { id: string; chatbot_name: string; created_at: string };
export default function HandoffManager({
  tenantId,
  initialHandoffs,
  members,
  conversations
}: {
  tenantId: string;
  initialHandoffs: Handoff[];
  members: Member[];
  conversations: Conversation[];
}) {
  const [items, setItems] = useState(initialHandoffs);
  const [filter, setFilter] = useState('');
  const [conversationId, setConversationId] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  async function call(path: string, method: string, body?: unknown) {
    const response = await tenantFetch(`/api/tenants/${tenantId}/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error();
    return response.status === 204 ? null : response.json();
  }
  async function create(event: React.FormEvent) {
    event.preventDefault();
    try {
      const value = (await call('handoffs', 'POST', { conversationId, notes })) as Handoff;
      setItems([value, ...items]);
      setConversationId('');
      setNotes('');
    } catch {
      setError('Unable to create handoff.');
    }
  }
  async function update(item: Handoff, body: unknown) {
    try {
      const value = (await call(`handoffs/${item.id}`, 'PATCH', body)) as Handoff;
      setItems(
        items.map((current) => (current.id === item.id ? { ...current, ...value } : current))
      );
    } catch {
      setError('Unable to update handoff.');
    }
  }
  const shown = items.filter((item) => !filter || item.status === filter);
  return (
    <main className="page">
      <PageIntro
        title="Human handoff"
        description="Route conversations to a team member and track them through resolution."
        section="Inbox"
        icon="handoffs"
      />
      <form className="botform" onSubmit={create}>
        <label>
          Conversation
          <select
            required
            value={conversationId}
            onChange={(event) => setConversationId(event.target.value)}
          >
            <option value="">Choose conversation</option>
            {conversations.map((conversation) => (
              <option key={conversation.id} value={conversation.id}>
                {conversation.chatbot_name} · {new Date(conversation.created_at).toLocaleString()}
              </option>
            ))}
          </select>
        </label>
        <label>
          Internal note
          <input
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Internal handoff note"
          />
        </label>
        <button>Create handoff</button>
      </form>
      <label>
        Filter by status
        <select value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">All statuses</option>
          <option value="open">Pending</option>
          <option value="assigned">Assigned</option>
          <option value="resolved">Resolved</option>
          <option value="closed">Closed</option>
        </select>
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!shown.length && <p className="panel">No handoffs match this status.</p>}
      <div className="table">
        {shown.map((item) => (
          <div key={item.id}>
            <span>
              <b>Conversation {item.conversation_id}</b>
              <small>
                {item.resolved_at
                  ? `Resolved ${new Date(item.resolved_at).toLocaleString()}`
                  : 'Open'}
              </small>
              <label>
                Internal notes
                <textarea
                  defaultValue={item.internal_notes}
                  onBlur={(event) =>
                    update(item, {
                      status: item.status,
                      assignedTo: item.assigned_to,
                      notes: event.target.value
                    })
                  }
                />
              </label>
            </span>
            <section className="actions">
              <label>
                Assigned member
                <select
                  value={item.assigned_to ?? ''}
                  onChange={(event) =>
                    update(item, {
                      status: event.target.value ? 'assigned' : 'open',
                      assignedTo: event.target.value || null,
                      notes: item.internal_notes
                    })
                  }
                >
                  <option value="">Unassigned</option>
                  {members
                    .filter((member) => member.status === 'active')
                    .map((member) => (
                      <option key={member.user_id} value={member.user_id}>
                        {member.email}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Handoff status
                <select
                  value={item.status}
                  onChange={(event) =>
                    update(item, {
                      status: event.target.value,
                      assignedTo: item.assigned_to,
                      notes: item.internal_notes
                    })
                  }
                >
                  <option value="open">Pending</option>
                  <option value="assigned">Assigned</option>
                  <option value="resolved">Resolve</option>
                  <option value="closed">Close</option>
                </select>
              </label>
            </section>
          </div>
        ))}
      </div>
    </main>
  );
}
