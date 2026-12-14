import { expect, it, vi } from 'vitest';
import { extractPage, previewSite, hasWidget } from './website-content.js';
import { fetchPublicPage } from './demo-website.js';
const host = 'https://docs.example.com';
it('extracts inert text and limits discovered destinations to public same-site paths', () => {
  const result = extractPage(
    '<title>Secret</title><article>Sales &amp; Help</article><form>private</form><div hidden>hidden</div><style>hidden</style><script>steal()</script><p>Read <b>this</b></p><a href="/two">Next</a><a href="/two"></a><a href="//other.example.com"></a><a href="/?key=a"></a><a href="/ignored" rel="nofollow"></a>',
    host
  );
  expect(result.text).toBe('Sales & Help\nRead this\nNext');
  expect(
    extractPage(
      '<head><base href="https://other.example.com"></head><h1>Guide</h1><a href="/returns">Returns</a>',
      host
    )
  ).toEqual({ text: 'Guide\nReturns', links: [] });
  expect(result.links).toEqual([host + '/two']);
  expect(
    extractPage(
      '<main>Site</main>' +
        Array.from({ length: 80 }, (_, i) => '<a href="/' + i + '">link</a>').join(''),
      host
    ).links
  ).toHaveLength(30);
});
it('never requests non-public destinations or follows redirects off-site', async () => {
  const read = vi.fn(async () => ({ redirect: 'https://another.example.com' }));
  await expect(fetchPublicPage(host, async () => ['169.254.169.254'], read)).rejects.toThrow(
    'UNSAFE_ADDRESS'
  );
  expect(read).not.toHaveBeenCalled();
  await expect(fetchPublicPage(host, async () => ['93.184.216.34'], read)).rejects.toThrow(
    'UNSAFE_REDIRECT'
  );
  expect(read).toHaveBeenCalledTimes(1);
  const cancelled = AbortSignal.abort();
  await expect(
    fetchPublicPage(host, async () => ['93.184.216.34'], read, cancelled)
  ).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(1);
});
it('filters unindexable documents and keeps the canonical URL', async () => {
  const page = async () => ({ html: '<p>Returns</p>', url: host + '/policy', title: undefined });
  const signal = new AbortController().signal;
  expect(await previewSite(host, signal, page)).toMatchObject({
    text: 'Returns',
    url: host + '/policy',
    filename: 'docs.example.com-policy.txt'
  });
  await expect(
    previewSite(host, signal, async () => ({ ...(await page()), html: '<script>hidden</script>' }))
  ).rejects.toThrow('EMPTY_PAGE');
});
it('requires the exact script, bot and API in executable HTML', () => {
  const tag =
    '<script data-bot="abc" src="https://app.example.com/widget.js" data-api="https://api.example.com"></script>';
  const matches = (html: string) =>
    hasWidget(html, 'https://app.example.com', 'https://api.example.com', 'abc');
  expect(matches(tag)).toBe(true);
  for (const html of [
    '<!--' + tag + '-->',
    '<template>' + tag + '</template>',
    tag.replace('abc', 'other'),
    tag.replace('app.', 'bad.'),
    tag.replace('api.', 'bad.'),
    tag.replace('<script', '<script type="text/plain"')
  ])
    expect(matches(html)).toBe(false);
});
