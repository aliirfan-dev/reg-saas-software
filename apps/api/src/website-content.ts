import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { fetchPublicPage, websiteUrl } from './demo-website.js';
const hidden = new Set([
  'script',
  'style',
  'template',
  'noscript',
  'svg',
  'math',
  'form',
  'iframe',
  'object',
  'head',
  'canvas',
  'textarea',
  'select',
  'button'
]);
const block = new Set(
  'article section aside div main p h1 h2 h3 h4 h5 h6 br ul ol li tr td th pre blockquote header footer nav'.split(
    ' '
  )
);
export function extractPage(html: string, url: string) {
  const doc = parse(html);
  const stack: (Tree.Node | null)[] = [doc],
    text: string[] = [],
    links = new Set<string>();
  const base = websiteUrl(url);
  const root = doc.childNodes.find((n) => 'tagName' in n && n.tagName === 'html');
  const head =
    root && 'childNodes' in root
      ? root.childNodes.find((n) => 'tagName' in n && n.tagName === 'head')
      : undefined;
  let hasBase = !!(
    head &&
    'childNodes' in head &&
    head.childNodes.some((n) => 'tagName' in n && n.tagName === 'base')
  );
  while (stack.length) {
    const node = stack.pop();
    if (!node) {
      text.push('\n');
      continue;
    }
    if ('value' in node) {
      text.push(node.value);
      continue;
    }
    if ('tagName' in node) {
      const tag = node.tagName;
      const attrs = Object.fromEntries(node.attrs.map((a) => [a.name, a.value]));
      if (tag === 'base' && attrs.href !== undefined) hasBase = true;
      if (
        hidden.has(tag) ||
        attrs.hidden !== undefined ||
        attrs['aria-hidden'] === 'true' ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style ?? '')
      )
        continue;
      if (
        tag === 'a' &&
        attrs.href &&
        links.size < 30 &&
        !attrs.rel?.toLowerCase().includes('nofollow') &&
        attrs.download === undefined &&
        !attrs.href.includes('#')
      ) {
        try {
          const next = websiteUrl(new URL(attrs.href, base).href);
          if (next.origin === base.origin && next.href !== base.href) links.add(next.href);
        } catch {
          /* Ignore non-public links. */
        }
      }
      if (block.has(tag)) {
        text.push('\n');
        stack.push(null);
      }
    }
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  return {
    text: text
      .join('')
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n'),
    links: hasBase ? [] : [...links]
  };
}
export async function previewSite(input: string, signal: AbortSignal, read = fetchPublicPage) {
  const page = await read(input, undefined, undefined, signal);
  const { text, links } = extractPage(page.html ?? '', page.url);
  if (!text) throw Error('EMPTY_PAGE');
  const u = new URL(page.url);
  return {
    url: page.url,
    filename: (u.hostname + u.pathname).replace(/[^a-z0-9.-]+/gi, '-').slice(0, 110) + '.txt',
    text,
    links
  };
}
export function hasWidget(html: string, app: string, api: string, bot: string) {
  const doc = parse(html);
  const nodes: Tree.Node[] = [doc];
  while (nodes.length) {
    const n = nodes.pop()!;
    if ('tagName' in n) {
      if (
        n.tagName === 'template' ||
        n.tagName === 'noscript' ||
        n.namespaceURI !== 'http://www.w3.org/1999/xhtml'
      )
        continue;
      if (n.tagName === 'script') {
        const a = Object.fromEntries(n.attrs.map((x) => [x.name, x.value]));
        if (
          a.src === new URL('/widget.js', app).href &&
          a['data-bot'] === bot &&
          a['data-api']?.replace(/\/$/, '') === api.replace(/\/$/, '') &&
          a.nomodule === undefined &&
          ['', 'text/javascript', 'application/javascript'].includes(a.type ?? '')
        )
          return true;
      }
    }
    if ('childNodes' in n) for (const child of n.childNodes) nodes.push(child);
  }
  return false;
}
