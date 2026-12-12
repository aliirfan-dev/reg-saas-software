import { describe, expect, it, vi } from 'vitest';
import type { ScopedClient } from '@rag/database';
import { agentRevisions } from './agent-revisions.js';

describe('agent configuration revision compatibility', () => {
  it('restores legacy instruction-only versions without replacing current settings', async () => {
    const currentConfiguration = {
      instructions: 'Current instructions',
      welcomeMessage: 'Current welcome',
      language: 'fr',
      responseStyle: 'technical',
      chatProviderCredentialId: null,
      branding: {},
      allowedDomains: [],
      workspaceMemoryEnabled: true,
      personalMemoryEnabled: false,
      autoMemoryCaptureEnabled: false
    };
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
      calls.push(values === undefined ? { sql } : { sql, values });
      if (sql.startsWith('SELECT id FROM chatbots')) return { rows: [{ id: 'bot' }] };
      if (
        sql.startsWith(
          'SELECT revision::integer,instructions,configuration FROM agent_revisions'
        ) &&
        calls.length === 2
      )
        return {
          rows: [
            {
              revision: 2,
              instructions: 'Current instructions',
              configuration: currentConfiguration
            }
          ]
        };
      if (sql.startsWith('SELECT instructions,configuration FROM agent_revisions'))
        return { rows: [{ instructions: 'Legacy instructions', configuration: null }] };
      if (
        sql.startsWith(
          'SELECT revision::integer,instructions,configuration FROM agent_revisions'
        ) &&
        calls.length > 4
      )
        return {
          rows: [
            {
              revision: 3,
              instructions: 'Legacy instructions',
              configuration: currentConfiguration
            }
          ]
        };
      if (sql.startsWith('UPDATE chatbots SET instructions=$2')) return { rows: [{ id: 'bot' }] };
      return { rows: [] };
    });
    const response = await agentRevisions(
      { query } as unknown as ScopedClient,
      'bot',
      'POST',
      { expectedRevision: 2, restoreRevision: 1 },
      null
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      revision: 3,
      instructions: 'Legacy instructions',
      configuration: currentConfiguration
    });
    const update = calls.find(({ sql }) => sql.startsWith('UPDATE chatbots SET instructions=$2'));
    expect(update?.values).toEqual(['bot', 'Legacy instructions']);
    expect(calls.some(({ sql }) => sql.includes('provider_credentials'))).toBe(false);
  });
});
