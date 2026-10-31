import { describe, expect, it } from 'vitest';
import { DocumentRepository } from './repositories.js';
import type { ScopedClient } from './client.js';

describe('tenant-scoped document repository', () => {
  it('does not accept a browser-supplied tenant identifier and binds reads to database tenant context', async () => {
    const calls: string[] = [];
    const client: ScopedClient = {
      query: async (text) => {
        calls.push(text);
        return { rows: [] };
      }
    };
    await new DocumentRepository().findById(client, '44444444-4444-4444-8444-444444444444');
    expect(calls[0]).toContain('tenant_id = app_tenant_id()');
    expect(calls[0]).not.toContain('tenantId');
  });
});
