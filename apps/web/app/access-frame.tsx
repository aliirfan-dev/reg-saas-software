import Link from 'next/link';
import type { ReactNode } from 'react';

const captions = {
  login: ['Your private', 'workspace.', 'Sign in to manage your sources and assistants.'],
  register: ['A place for', 'your knowledge.', 'Create a workspace for your documents and team.'],
  invitation: ['A shared', 'workspace.', 'Accept your invitation to work with your team.'],
  reset: ['Recover', 'access.', 'Use your email to reset your workspace password.']
} as const;

export function AccessFrame({
  flow,
  children
}: {
  flow: keyof typeof captions;
  children: ReactNode;
}) {
  const [heading, emphasis, detail] = captions[flow];
  return (
    <main className="auth access-spread-layout">
      <div className="access-frontispiece">
        <Link href="/" className="access-signature" aria-label="RAG+ home">
          <i className="brand-blade" aria-hidden="true" />
          RAG+
        </Link>
        <div
          className="access-scene"
          style={{ backgroundImage: `url(/chambers/${flow}.webp)` }}
          aria-hidden="true"
        />
        <div className="access-caption">
          <p>
            {heading} <strong>{emphasis}</strong>
          </p>
          <span>{detail}</span>
        </div>
      </div>
      <div className="access-fields">{children}</div>
    </main>
  );
}
