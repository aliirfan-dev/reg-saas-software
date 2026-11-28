import { expect, it, vi } from 'vitest';
import { lookup } from 'node:dns/promises';
import { providerFetch } from './provider-network.js';
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
it('stops connection if an approved DNS name resolves to a private address', async () => {
  vi.mocked(lookup).mockResolvedValue({ address: '127.0.0.1', family: 4 });
  await expect(
    providerFetch('https://gateway.example/v1', { method: 'POST', body: '{}' })
  ).rejects.toThrow('Provider address unavailable');
  expect(lookup).toHaveBeenCalledWith('gateway.example', { family: 4 });
});
