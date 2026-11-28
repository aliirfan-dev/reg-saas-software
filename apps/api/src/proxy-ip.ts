import { isIP } from 'node:net';
function address(raw: string | undefined) {
  if (!raw || !isIP(raw) || raw.includes('%')) return undefined;
  if (raw.startsWith('::ffff:') && isIP(raw.slice(7)) === 4) return raw.slice(7);
  return isIP(raw) === 6 ? new URL('http://[' + raw + ']').hostname.slice(1, -1) : raw;
}
export function clientAddress(
  remote: string | undefined,
  forwarded: string | string[] | undefined,
  trusted: string[]
) {
  const peer = address(remote);
  if (!peer) return 'unknown';
  if (typeof forwarded === 'string' && trusted.some((ip) => address(ip) === peer))
    return address(forwarded.trim()) ?? peer;
  return peer;
}
