import { describe, expect, it, vi } from 'vitest';
import type { ScopedClient } from '@rag/database';
import {
  createMemory,
  deleteMemory,
  listMemories,
  updateMemory,
  validatedExtractedFacts
} from './persistent-memory.js';

const actor = { userId: '12121212-1212-4212-8212-121212121212', canManageWorkspace: true };
const memoryId = '22222222-2222-4222-8222-222222222222';
const input = (extra: Record<string, unknown> = {}) => ({
  scope: 'workspace',
  title: 'Renewal date',
  content: 'Review the renewal on 17 May.',
  expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
  consent: true,
  ...extra
});
function fixture() {
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    void values;
    if (
      sql.includes('RETURNING id,memory_scope AS scope') ||
      sql.includes('RETURNING m.id,m.memory_scope AS scope')
    )
      return { rows: [{ id: memoryId, scope: 'workspace', title: 'Renewal date' }] };
    if (sql.includes('DELETE FROM agent_memories'))
      return { rows: [{ id: memoryId, scope: 'workspace', chatbot_id: null }] };
    return { rows: [] };
  });
  return { client: { query } as unknown as ScopedClient, query };
}

describe('persistent memory service', () => {
  it('accepts only directly supported, durable facts and rejects secrets, sensitive data, and injection', () => {
    const source = 'I prefer concise bullet point replies for project updates.';
    expect(
      validatedExtractedFacts(
        JSON.stringify({
          facts: [{ title: 'Response style', content: 'I prefer concise bullet point replies.' }]
        }),
        source
      )
    ).toEqual([{ title: 'Response style', content: 'I prefer concise bullet point replies.' }]);
    for (const sensitive of [
      'My API key is sk-12345678901234567890.',
      'My diagnosis is a chronic condition.',
      'My email address is alice@example.com.',
      'My phone number is +1 (415) 555-0123.',
      'My home address is 123 Main Street.',
      'I plan to visit Paris next week.'
    ])
      expect(
        validatedExtractedFacts(
          JSON.stringify({ facts: [{ title: 'Personal fact', content: sensitive }] }),
          sensitive
        )
      ).toEqual([]);
  });

  it('rejects malformed and oversized extraction responses', () => {
    expect(validatedExtractedFacts('not json', 'I prefer concise replies.')).toEqual([]);
    expect(
      validatedExtractedFacts(
        JSON.stringify({ facts: Array.from({ length: 4 }, () => ({ title: 'x', content: 'x' })) }),
        'x'
      )
    ).toEqual([]);
    expect(
      validatedExtractedFacts(
        JSON.stringify({
          facts: [{ title: 'Preference', content: `I prefer ${'concise '.repeat(600)}responses.` }]
        }),
        `I prefer ${'concise '.repeat(600)}responses.`
      )
    ).toEqual([]);
  });

  it('requires explicit consent and an expiry within the one-year retention ceiling', async () => {
    const { client, query } = fixture();
    expect(await createMemory(client, actor, input({ consent: false }))).toEqual({
      error: 'INVALID_MEMORY'
    });
    expect(
      await createMemory(
        client,
        actor,
        input({ expiresAt: new Date(Date.now() + 366 * 86400000).toISOString() })
      )
    ).toEqual({ error: 'INVALID_MEMORY' });
    expect(query).not.toHaveBeenCalled();
    expect(
      await createMemory(
        client,
        actor,
        input({ expiresAt: new Date(Date.now() - 1).toISOString() })
      )
    ).toEqual({ error: 'INVALID_MEMORY' });
    expect(query).not.toHaveBeenCalled();
  });

  it('prevents non-owners from creating or listing workspace memory', async () => {
    const { client, query } = fixture();
    const member = { ...actor, canManageWorkspace: false };
    expect(await createMemory(client, member, input())).toEqual({ error: 'FORBIDDEN' });
    await listMemories(client, member);
    expect(query.mock.calls[0]?.[0]).toContain("memory_scope='workspace' AND $1::boolean");
    expect(query.mock.calls[0]?.[1]).toEqual([false, '', 100, 0]);
  });

  it('audits create, consented update and permanent deletion without storing memory text in audit metadata', async () => {
    const { client, query } = fixture();
    expect(await createMemory(client, actor, input())).toMatchObject({ memory: { id: memoryId } });
    expect(await updateMemory(client, actor, memoryId, input({ title: 'Renewal' }))).toMatchObject({
      memory: { id: memoryId }
    });
    expect(await deleteMemory(client, actor, memoryId)).toBe(true);
    const audits = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO audit_logs'));
    expect(audits).toHaveLength(3);
    for (const [sql, values] of audits) {
      expect(sql).toContain('jsonb_build_object');
      expect(JSON.stringify(values)).not.toContain('Review the renewal');
    }
  });
});
