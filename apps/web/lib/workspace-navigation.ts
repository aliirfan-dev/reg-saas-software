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
      ['Audit log', '/dashboard/audit'],
      ['Product knowledge', '/dashboard/product-knowledge']
    );
  if (member) {
    groups.push(
      {
        name: 'Workspace tools',
        links: [
          ['Workspace', '/dashboard/workspace'],
          ['Chatbots', '/dashboard/chatbots'],
          ['Persistent memory', '/dashboard/memory'],
          ['Knowledge base', '/dashboard/knowledge-base'],
          ['Playground', '/dashboard/playground'],
          ...(!admin ? [['Product knowledge', '/dashboard/product-knowledge'] as const] : []),
          ...(admin || owner ? [['AI providers', '/dashboard/providers'] as const] : [])
        ]
      },
      {
        name: 'Operations',
        links: [
          ['Conversations', '/dashboard/conversations'],
          ['Leads', '/dashboard/leads'],
          ['Handoffs', '/dashboard/handoffs'],
          ['Support', '/dashboard/support'],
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
