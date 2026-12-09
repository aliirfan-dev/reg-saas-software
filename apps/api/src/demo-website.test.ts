import { describe, expect, it, vi } from 'vitest';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { readWebsiteResponse, inspectWebsite, routableIPv4, websiteUrl } from './demo-website.js';
describe('bounded demo website reader', () => {
  it('enforces the media type and byte limit on the actual response stream', async () => {
    const response = (type: string) => {
      const r = new IncomingMessage(new Socket());
      r.statusCode = 200;
      r.headers = { 'content-type': type };
      return r;
    };
    await expect(readWebsiteResponse(response('application/json'))).rejects.toThrow(
      'UNSUPPORTED_PAGE'
    );
    const oversized = response('text/html'),
      large = readWebsiteResponse(oversized);
    oversized.push(Buffer.alloc(256 * 1024 + 1));
    await expect(large).rejects.toThrow('PAGE_TOO_LARGE');
    const valid = response('text/html; charset=utf-8'),
      result = readWebsiteResponse(valid);
    valid.push('<title>Design &amp; Build</title>');
    valid.push(null);
    expect(await result).toEqual({ title: 'Design & Build' });
  });

  it.each([
    'http://example.com',
    'https://localhost',
    'https://[::1]',
    'https://2130706433',
    'https://user@host.com',
    'https://host.com:9000',
    'https://host.com/?secret=value'
  ])('rejects unsafe input %s', (url) => expect(() => websiteUrl(url)).toThrow());
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.31.0.1',
    '169.254.169.254',
    '168.63.129.16',
    '192.168.0.1',
    '100.64.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '::ffff:127.0.0.1'
  ])('denies non-public address %s', (ip) => expect(routableIPv4(ip)).toBe(false));
  it('rejects mixed DNS results before connecting', async () => {
    const read = vi.fn();
    await expect(
      inspectWebsite('https://example.com', async () => ['93.184.216.34', '10.0.0.1'], read)
    ).rejects.toThrow('UNSAFE_ADDRESS');
    expect(read).not.toHaveBeenCalled();
  });
  it('pins one address across redirects and restricts origin and hops', async () => {
    const lookup = vi.fn(async () => ['93.184.216.34']);
    const read = vi.fn(async (u: URL) =>
      u.pathname === '/' ? { redirect: '/about' } : { title: 'About' }
    );
    expect(await inspectWebsite('https://example.com', lookup, read)).toEqual({
      url: 'https://example.com/about',
      title: 'About'
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.map((args) => (args as unknown[])[1])).toEqual([
      '93.184.216.34',
      '93.184.216.34'
    ]);
    await expect(
      inspectWebsite('https://example.com', lookup, async () => ({ redirect: 'https://other.com' }))
    ).rejects.toThrow('UNSAFE_REDIRECT');
    await expect(
      inspectWebsite('https://example.com', lookup, async () => ({ redirect: '/loop' }))
    ).rejects.toThrow('REDIRECT_LIMIT');
  });
});
