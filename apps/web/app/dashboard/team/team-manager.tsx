'use client';
import { PageIntro } from '../page-intro';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
type Member = {
  user_id: string;
  email: string;
  role: 'client_owner' | 'client_member';
  status: string;
};
export default function TeamManager({
  tenantId,
  initialMembers,
  canManage
}: {
  tenantId: string;
  initialMembers: Member[];
  canManage: boolean;
}) {
  const members = initialMembers;
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const router = useRouter();
  async function call(path: string, method: string, body?: unknown) {
    const response = await tenantFetch(`/api/tenants/${tenantId}/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error();
    return response.status === 204 ? null : response.json();
  }
  async function invite(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await call('invitations', 'POST', { email, role: 'client_member' });
      setEmail('');
      setNotice('Invitation created. Delivery uses the configured mail adapter.');
    } catch {
      setError('Unable to create invitation.');
    } finally {
      setBusy(false);
    }
  }
  async function update(member: Member, body: unknown) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await call(`members/${member.user_id}`, 'PATCH', body);
      router.refresh();
      setNotice('Member updated.');
    } catch {
      setError('Unable to update this member.');
    } finally {
      setBusy(false);
    }
  }
  async function remove(member: Member) {
    if (!confirm(`Remove ${member.email}?`)) return;
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await call(`members/${member.user_id}`, 'DELETE');
      router.refresh();
      setNotice('Member removed.');
    } catch {
      setError('Unable to remove this member.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="page">
      <PageIntro
        title="Team"
        description="Invite collaborators and manage their workspace permissions."
        section="Directory"
        icon="team"
      />
      {canManage && (
        <form className="botform" onSubmit={invite}>
          <label>
            Invite by email
            <input
              required
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="member@example.com"
            />
          </label>
          <button disabled={busy}>Invite member</button>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      <div className="table">
        {members.map((member) => (
          <div key={member.user_id}>
            <span>
              <b>{member.email}</b>
              <small>
                {member.role.replace('_', ' ')} · {member.status}
              </small>
            </span>
            {canManage && (
              <section className="actions">
                <button
                  disabled={busy}
                  onClick={() =>
                    update(member, {
                      role: member.role === 'client_owner' ? 'client_member' : 'client_owner'
                    })
                  }
                >
                  Change role
                </button>
                <button
                  disabled={busy}
                  onClick={() => update(member, { suspended: member.status !== 'suspended' })}
                >
                  {member.status === 'suspended' ? 'Reactivate' : 'Suspend'}
                </button>
                <button disabled={busy} className="danger" onClick={() => remove(member)}>
                  Remove
                </button>
              </section>
            )}
          </div>
        ))}
      </div>
    </main>
  );
}
