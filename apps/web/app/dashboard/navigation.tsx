'use client';
import { Glyph } from './glyph';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useRef, useState } from 'react';
import { workspaceNavigation, activeDestination } from '../../lib/workspace-navigation';
export default function Navigation({
  admin,
  member,
  owner
}: {
  admin: boolean;
  member: boolean;
  owner: boolean;
}) {
  const path = usePathname(),
    [expanded, setExpanded] = useState(false),
    trigger = useRef<HTMLButtonElement>(null);
  return (
    <aside
      className="workspace-nav"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && expanded) {
          setExpanded(false);
          trigger.current?.focus();
        }
      }}
    >
      <div className="nav-heading">
        <Link href="/dashboard" className="brand" aria-label="RAG+ overview">
          <i className="brand-blade" aria-hidden="true" />
          RAG<span>+</span>
        </Link>
        <button
          type="button"
          className="menu-toggle secondary"
          ref={trigger}
          aria-expanded={expanded}
          aria-controls="workspace-links"
          onClick={() => setExpanded(!expanded)}
        >
          Menu
        </button>
      </div>
      <div className={'nav-body' + (expanded ? ' expanded' : '')} id="workspace-links">
        <nav aria-label="Workspace navigation">
          {workspaceNavigation(admin, member, owner).map((group) => (
            <section key={group.name}>
              <p className="workspace">{group.name}</p>
              {group.links.map(([label, href]) => (
                <Link
                  key={href}
                  href={href}
                  aria-current={activeDestination(path, href) ? 'page' : undefined}
                  onClick={() => {
                    if (expanded) {
                      setExpanded(false);
                      document.getElementById('workspace-content')?.focus();
                    }
                  }}
                >
                  <Glyph name={href.split('/').pop() ?? 'overview'} />
                  {label}
                </Link>
              ))}
            </section>
          ))}
        </nav>
        <form action="/api/auth/logout" method="post">
          <button className="signout">
            <Glyph name="logout" />
            Sign out
          </button>
        </form>
      </div>
    </aside>
  );
}
