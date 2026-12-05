import { describe, it, expect } from 'vitest';
import { activeDestination, workspaceNavigation } from './workspace-navigation';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
describe('workspace navigation', () => {
  it('lists existing pages exactly once for a platform administrator with a tenant membership', () => {
    const routes = workspaceNavigation(true, true).flatMap((group) =>
      group.links.map(([, href]) => href)
    );
    expect(new Set(routes).size).toBe(routes.length);
    for (const href of routes)
      expect(existsSync(resolve('apps/web/app', href.slice(1), 'page.tsx'))).toBe(true);
  });
  it('shows only destinations appropriate to the signed-in identity', () => {
    const paths = (admin: boolean, member: boolean) =>
      workspaceNavigation(admin, member).flatMap((g) => g.links.map(([, href]) => href));
    expect(paths(false, false)).toEqual(['/dashboard']);
    expect(paths(false, true)).toContain('/dashboard/playground');
    expect(paths(false, true)).not.toContain('/dashboard/providers');
    expect(
      workspaceNavigation(false, true, true).flatMap((g) => g.links.map(([, href]) => href))
    ).toContain('/dashboard/providers');
    expect(paths(false, true)).not.toContain('/dashboard/admin/billing');
    expect(paths(true, false)).not.toContain('/dashboard/billing');
  });
  it('marks client details under clients and keeps overview exclusive', () => {
    expect(activeDestination('/dashboard/clients/abc', '/dashboard/clients')).toBe(true);
    expect(activeDestination('/dashboard/clients', '/dashboard')).toBe(false);
    expect(activeDestination('/dashboard/billing', '/dashboard/admin/billing')).toBe(false);
  });
});
