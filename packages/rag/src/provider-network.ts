import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4, isIP } from 'node:net';

const reserved = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['168.63.129.16', 32],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const)
  reserved.addSubnet(network, prefix);
export function publicProviderAddress(address: string) {
  return isIPv4(address) && !reserved.check(address);
}

// Pin the validated DNS answer to this TLS connection. Redirects are not followed.
export const providerFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.protocol !== 'https:' || isIP(url.hostname) || url.hostname.includes(':'))
    throw new Error('Invalid provider host');
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        family: 4,
        agent: false,
        lookup: (host, _options, callback) => {
          lookup(host, { family: 4 })
            .then(({ address }) => {
              if (!publicProviderAddress(address)) throw new Error('Invalid provider address');
              callback(null, address, 4);
            })
            .catch(() => callback(new Error('Provider address unavailable'), '', 4));
        },
        method: init.method ?? 'POST',
        headers: Object.fromEntries(new Headers(init.headers)),
        signal: init.signal ?? undefined
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (part: Buffer) => chunks.push(part));
        res.on('error', reject);
        res.on('end', () =>
          resolve(
            new Response(
              [204, 205, 304].includes(res.statusCode ?? 0) ? null : Buffer.concat(chunks),
              { status: res.statusCode ?? 502 }
            )
          )
        );
      }
    );
    req.on('error', reject);
    req.end(init.body);
  });
};
