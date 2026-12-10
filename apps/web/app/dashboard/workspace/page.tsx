import Referrals from './referrals';
import { referralCode } from '../../../lib/referral-link';
import { BusinessProfileForm } from './business-profile';
import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import EmailVerification from './email-verification';
import CustomerReference from './customer-reference';
import Link from 'next/link';
import { redirect } from 'next/navigation';

export default async function Workspace({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string; ref?: string }>;
}) {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your identity.</main>;
  const user = (await me.json()) as { memberships: { tenantId: string; role: string }[] };
  const preferred = (await searchParams).tenant;
  const tenantId = preferred
    ? user.memberships.find((m) => m.tenantId === preferred)?.tenantId
    : user.memberships[0]?.tenantId;
  if (!tenantId)
    return <main className="state">No client workspace is assigned to this account.</main>;
  const response = await fetch(`${api}/v1/tenants/${tenantId}/workspace`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (response.status === 403)
    return <main className="state">You are not authorized for this workspace.</main>;
  if (!response.ok) return <main className="state">Unable to load workspace data.</main>;
  const isOwner = user.memberships.some(
    (m) => m.tenantId === tenantId && m.role === 'client_owner'
  );
  const profileResponse = isOwner
    ? await fetch(api + '/v1/tenants/' + tenantId + '/customer-profile', {
        headers: { cookie },
        cache: 'no-store'
      })
    : null;
  const profile = profileResponse?.ok ? await profileResponse.json() : null;
  const referralResponse = isOwner
    ? await fetch(api + '/v1/tenants/' + tenantId + '/referrals/summary', {
        headers: { cookie },
        cache: 'no-store'
      })
    : null;
  const referrals = referralResponse?.ok ? await referralResponse.json() : null;
  const data = (await response.json()) as {
    chatbotCount: number;
    documentCount: number;
    memberCount: number;
    emailVerifiedAt: string | null;
    customerId: string;
    name: string;
    status: string;
    registeredAt: string;
    subscription: { plan: string | null; status: string; periodEndsAt: string | null } | null;
    onboarding: Record<'chatbot' | 'upload' | 'indexing' | 'allowedWebsite' | 'answered', boolean>;
  };
  return (
    <main className="page">
      <Link className="back" href="/dashboard">
        ← Overview
      </Link>
      <PageIntro
        title="Workspace"
        description="Manage the people, assistants and documents in your workspace."
        section="Directory"
        icon="workspace"
      />
      <section className="panel">
        <h2>{data.name}</h2>
        <CustomerReference value={data.customerId} />
        {isOwner && <Link href={'/dashboard/webhooks?tenant=' + tenantId}>Event deliveries</Link>}
        {isOwner && <Link href={'/dashboard/mcp?tenant=' + tenantId}>AI client connections</Link>}
        {isOwner && (
          <Link href={'/dashboard/workspace/health?tenant=' + tenantId}>
            View workspace activity
          </Link>
        )}
        <EmailVerification tenant={tenantId} verifiedAt={data.emailVerifiedAt} />
        <p>
          Account status: {data.status} · Registered{' '}
          {new Date(data.registeredAt).toISOString().slice(0, 10)}
        </p>
        <p>
          Subscription:{' '}
          {data.subscription
            ? [data.subscription.plan, data.subscription.status].filter(Boolean).join(' · ')
            : 'Unassigned'}
        </p>
        {data.subscription?.periodEndsAt && (
          <p>
            Subscription period ends{' '}
            {new Date(data.subscription.periodEndsAt).toISOString().slice(0, 10)}
          </p>
        )}
      </section>
      {profileResponse?.ok && (
        <BusinessProfileForm tenant={tenantId} initial={profile} name={data.name} />
      )}
      {profileResponse && !profileResponse.ok && (
        <p role="alert">Unable to load the business profile.</p>
      )}
      {referrals && (
        <Referrals
          tenant={tenantId}
          summary={referrals}
          suggested={referralCode((await searchParams).ref)}
        />
      )}
      {referralResponse && !referralResponse.ok && <p role="alert">Unable to load referrals.</p>}
      <div className="grid">
        <article>
          <p>Chatbots</p>
          <strong>{data.chatbotCount}</strong>
          <span>{data.chatbotCount ? 'Configured chatbots' : 'No chatbots configured'}</span>
        </article>
        <article>
          <p>Documents</p>
          <strong>{data.documentCount}</strong>
          <span>{data.documentCount ? 'Uploaded documents' : 'No documents yet'}</span>
        </article>
        <article>
          <p>Team members</p>
          <strong>{data.memberCount}</strong>
          <span>Authorized tenant members</span>
        </article>
      </div>
      <section className="panel">
        <h2>Workspace setup</h2>
        <ul>
          {(
            [
              ['chatbot', 'Create a chatbot', '/dashboard/chatbots'],
              ['upload', 'Upload a source document', '/dashboard/knowledge-base'],
              ['indexing', 'Index a document', '/dashboard/knowledge-base'],
              ['answered', 'Receive a provider-backed chat answer', '/dashboard/playground'],
              [
                'allowedWebsite',
                'Configure an allowed website for an active chatbot',
                '/dashboard/chatbots'
              ]
            ] as const
          ).map(([step, label, href]) => (
            <li key={step}>
              <Link href={href}>{label}</Link> · {data.onboarding[step] ? 'Complete' : 'Pending'}
            </li>
          ))}
        </ul>
        <div className="actions">
          <Link className="button" href="/dashboard/chatbots">
            Manage chatbots
          </Link>
          <Link href="/dashboard/knowledge-base">Open knowledge base</Link>
        </div>
      </section>
    </main>
  );
}
