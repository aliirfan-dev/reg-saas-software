import type { IncomingMessage } from 'node:http';
import { Resolver } from 'node:dns/promises';
import { get } from 'node:https';
import { isIPv4, isIP } from 'node:net';

export function websiteUrl(input: string) {
  const u = new URL(input);
  if (
    u.protocol !== 'https:' ||
    u.port ||
    u.username ||
    u.password ||
    u.href.includes('?') ||
    u.href.includes('#') ||
    u.hash ||
    u.href.length > 1024 ||
    !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(u.hostname) ||
    isIP(u.hostname) ||
    /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|home\.arpa)$/i.test(u.hostname)
  )
    throw new Error('INVALID_WEBSITE');
  return u;
}
export function routableIPv4(address: string) {
  if (!isIPv4(address) || address === '168.63.129.16') return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a! >= 224 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}
const maxBytes = 256 * 1024;
type Page = { html?: string; redirect?: string };
function readHtml(res: IncomingMessage) {
  return new Promise<Page>((resolve, reject) => {
    const stop = (reason: string) => {
      reject(new Error(reason));
      res.destroy();
    };
    if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && res.headers.location) {
      resolve({ redirect: res.headers.location });
      res.destroy();
      return;
    }
    if (
      res.statusCode !== 200 ||
      res.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'text/html' ||
      (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')
    ) {
      stop('UNSUPPORTED_PAGE');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('INCOMPLETE_PAGE')));
    res.on('data', (b: Buffer) => {
      size += b.length;
      if (size > maxBytes) stop('PAGE_TOO_LARGE');
      else chunks.push(b);
    });
    res.on('end', () => {
      const html = Buffer.concat(chunks).toString('utf8');
      resolve({ html });
    });
  });
}
function titleOf(html: string) {
  const title = /<title(?:\s[^<>]{0,256})?>([^<>]{1,512})<\/title\s*>/i
    .exec(html)?.[1]
    ?.replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
  if (!title || Array.from(title).some((char) => char.charCodeAt(0) < 32))
    throw Error('TITLE_UNAVAILABLE');
  return title;
}
export async function readWebsiteResponse(res: IncomingMessage) {
  const page = await readHtml(res);
  return page.html === undefined ? { redirect: page.redirect } : { title: titleOf(page.html) };
}
async function readPage(u: URL, address: string, signal: AbortSignal) {
  return new Promise<Page>((resolve, reject) => {
    const request = get(
      {
        hostname: address,
        servername: u.hostname,
        port: 443,
        path: u.pathname,
        headers: { host: u.hostname, accept: 'text/html', 'accept-encoding': 'identity' },
        agent: false,
        signal,
        rejectUnauthorized: true
      },
      (res) => readHtml(res).then(resolve, reject)
    );
    request.on('error', reject);
  });
}
type Lookup = (hostname: string) => Promise<string[]>;
export async function inspectWebsite(
  input: string,
  resolveAddresses?: Lookup,
  read?: (
    url: URL,
    address: string,
    signal: AbortSignal
  ) => Promise<{ title?: string; redirect?: string }>
) {
  const result = await fetchPublicPage(input, resolveAddresses, read ?? readPage);
  return { url: result.url, title: result.title ?? titleOf(result.html ?? '') };
}
export async function fetchPublicPage(
  input: string,
  resolveAddresses?: Lookup,
  read: (
    u: URL,
    address: string,
    signal: AbortSignal
  ) => Promise<Page & { title?: string }> = readPage,
  outer?: AbortSignal
) {
  const first = websiteUrl(input);
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const signal = AbortSignal.any([AbortSignal.timeout(6000), ...(outer ? [outer] : [])]);
  signal.throwIfAborted();
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const addresses = await (resolveAddresses ?? ((host: string) => resolver.resolve4(host)))(
      first.hostname
    );
    if (!addresses.length || addresses.some((a) => !routableIPv4(a)))
      throw new Error('UNSAFE_ADDRESS');
    const address = addresses[0]!;
    let u = first;
    for (let i = 0; i <= 2; i++) {
      signal.throwIfAborted();
      const page = await read(u, address, signal);
      if (page.title || page.html !== undefined)
        return { title: page.title, html: page.html, url: u.href };
      if (!page.redirect) break;
      const target = websiteUrl(new URL(page.redirect, u).href);
      if (target.origin !== first.origin) throw new Error('UNSAFE_REDIRECT');
      u = target;
    }
    throw new Error('REDIRECT_LIMIT');
  } finally {
    signal.removeEventListener('abort', cancel);
    resolver.cancel();
  }
}
