type Destination = readonly [string, string];
export function workspaceNavigation(
  admin: boolean,
  member: boolean,
  owner = false
): { name: string; links: Destination[] }[] {
  const groups: { name: string; links: Destination[] }[] = [
    { name: admin ? 'Platform' : 'Workspace', links: [['Overview', '/dashboard']] }
  ];
  if (admin)
    groups[0]!.links.push(
      ['Clients', '/dashboard/clients'],
      ['Platform billing', '/dashboard/admin/billing'],
      ['Audit log', '/dashboard/audit']
    );
  if (member) {
    groups.push(
      {
        name: 'Workspace tools',
        links: [
          ['Workspace', '/dashboard/workspace'],
          ['Chatbots', '/dashboard/chatbots'],
          ['Knowledge base', '/dashboard/knowledge-base'],
          ['Playground', '/dashboard/playground'],
          ...(admin || owner ? [['AI providers', '/dashboard/providers'] as const] : [])
        ]
      },
      {
        name: 'Operations',
        links: [
          ['Conversations', '/dashboard/conversations'],
          ['Leads', '/dashboard/leads'],
          ['Handoffs', '/dashboard/handoffs'],
          ['Team', '/dashboard/team'],
          ['Billing', '/dashboard/billing']
        ]
      }
    );
  }
  return groups;
}
export function activeDestination(path: string, href: string) {
  return path === href || (href !== '/dashboard' && path.startsWith(href + '/'));
}
