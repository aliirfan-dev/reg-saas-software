'use client';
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
  initialMembers
}: {
  tenantId: string;
  initialMembers: Member[];
}) {
  const [members, setMembers] = useState<Member[]>(initialMembers);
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
    setError('');
    setNotice('');
    try {
      await call('invitations', 'POST', { email, role: 'client_member' });
      setEmail('');
      setNotice('Invitation created. Delivery uses the configured mail adapter.');
    } catch {
      setError('Unable to create invitation.');
    }
  }
  async function update(member: Member, body: unknown) {
    try {
      await call(`members/${member.user_id}`, 'PATCH', body);
      router.refresh();
    } catch {
      setError('Unable to update this member.');
    }
  }
  async function remove(member: Member) {
    if (!confirm(`Remove ${member.email}?`)) return;
    try {
      await call(`members/${member.user_id}`, 'DELETE');
      setMembers(members.filter((item) => item.user_id !== member.user_id));
    } catch {
      setError('Unable to remove this member.');
    }
  }
  return (
    <main className="page">
      <p className="eyebrow">CLIENT WORKSPACE</p>
      <h1>Team</h1>
      <form className="botform" onSubmit={invite}>
        <input
          required
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="member@example.com"
        />
        <button>Invite member</button>
      </form>
      {error && <p className="error">{error}</p>}
      {notice && <p className="success">{notice}</p>}
      <div className="table">
        {members.map((member) => (
          <div key={member.user_id}>
            <span>
              <b>{member.email}</b>
              <small>
                {member.role.replace('_', ' ')} · {member.status}
              </small>
            </span>
            <section className="actions">
              <button
                onClick={() =>
                  update(member, {
                    role: member.role === 'client_owner' ? 'client_member' : 'client_owner'
                  })
                }
              >
                Change role
              </button>
              <button onClick={() => update(member, { suspended: member.status !== 'suspended' })}>
                {member.status === 'suspended' ? 'Reactivate' : 'Suspend'}
              </button>
              <button className="danger" onClick={() => remove(member)}>
                Remove
              </button>
            </section>
          </div>
        ))}
      </div>
    </main>
  );
}
