import { describe, expect, it } from 'vitest';
import {
  parseBingSearchResults,
  parseSearchResults,
  readablePage,
  searchWeb,
} from '@/process/resources/builtinMcp/research/webTools';
import { isPublicAddress, validatePublicUrl } from '@/process/resources/builtinMcp/research/webAccess';

const bing = (title: string, host = 'example.com') =>
  '<li class="b_algo"><h2><a href="https://' + host + '/">' + title + '</a></h2></li>';
const searchPage = (url: string, text: string) => ({ url, text, contentType: 'text/html', status: 200 });
describe('built-in web research', () => {
  const domestic =
    '<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://www.pendu3d.com/"><em>班度科技</em> - 裸眼3D</a></h3><p class="res-desc"><span data-result-summary>光场显示</span></p></li>';

  it('handles the actual quoted company lookup without waiting for an overseas provider', async () => {
    const seen: URL[] = [];
    const result = await searchWeb('"班度科技" 公司 官网 主营业务', {
      read: async (url) => {
        seen.push(new URL(url));
        return searchPage(url, url.includes('so.com/') ? domestic : bing('班（汉语文字）_百度百科'));
      },
    });
    expect(result.results).toEqual([
      { title: '班度科技 - 裸眼3D', url: 'https://www.pendu3d.com/', snippet: '光场显示' },
    ]);
    expect(seen.map((u) => u.hostname)).toEqual(['www.so.com']);
    expect(seen[0].searchParams.get('q')).toBe('"班度科技" 公司 官网 主营业务');
  });

  it('recovers from single-character matches with a focused lookup in the same tool call', async () => {
    const seen: string[] = [];
    const result = await searchWeb('"新河光电" 公司 简介', {
      limit: 1,
      read: async (url) => {
        const u = new URL(url);
        const q = u.searchParams.get('q')!;
        seen.push(q);
        return searchPage(
          url,
          q === '新河光电' && u.hostname === 'cn.bing.com'
            ? bing('新（汉语文字）') + bing('新河光电 官网', 'optics.example.org')
            : bing('新（汉语文字）')
        );
      },
    });
    expect(result.results.map((r) => r.title)).toEqual(['新河光电 官网']);
    expect(seen).toHaveLength(2);
    expect(result.query).toBe('"新河光电" 公司 简介');
  });

  it('preserves site filters and does not return unrelated dictionary hits as success', async () => {
    const seen: string[] = [];
    await expect(
      searchWeb('"班度科技" 招聘 site:zhipin.com', {
        read: async (url) => {
          seen.push(new URL(url).searchParams.get('q')!);
          return searchPage(url, bing('班度科技', 'unrelated.example.org') + bing('班 - 汉典'));
        },
      })
    ).rejects.toThrow('WEB_SEARCH_NO_RELEVANT_RESULTS');
    expect(seen.every((query) => query.includes('site:zhipin.com'))).toBe(true);
  });

  it('retries the subject of a natural-language request when the domestic source is unavailable', async () => {
    const result = await searchWeb('介绍一下新河光电这个企业', {
      read: async (url) => {
        const u = new URL(url);
        if (u.hostname === 'www.so.com') throw new Error('timeout');
        return searchPage(url, u.searchParams.get('q') === '新河光电' ? bing('新河光电有限公司') : bing('介绍 - 汉典'));
      },
    });
    expect(result.results[0].title).toBe('新河光电有限公司');
  });

  it('stops the fallback chain when a caller cancels', async () => {
    const controller = new AbortController();
    let calls = 0;
    await expect(
      searchWeb('班度科技', {
        signal: controller.signal,
        read: async (url) => {
          calls++;
          controller.abort();
          return searchPage(url, domestic);
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
  });

  it('keeps a short Chinese query intact and supports actual Bing result markup', async () => {
    const result = await searchWeb('班度科技', {
      read: async (url) => {
        if (new URL(url).hostname !== 'cn.bing.com') throw new Error('unavailable');
        expect(new URL(url).searchParams.get('q')).toBe('班度科技');
        return searchPage(url, bing('<strong>班度</strong>科技（深圳）有限公司'));
      },
    });
    expect(result.results[0].title).toContain('班度科技');
  });

  it('does not mistake private links, advertisements or empty redirect targets for search hits', async () => {
    const result = await searchWeb('班度科技', {
      read: async (url) =>
        searchPage(
          url,
          domestic.replace('https://www.pendu3d.com/', 'http://127.0.0.1/') +
            domestic.replace('https://www.pendu3d.com/', '') +
            domestic +
            domestic
        ),
    });
    expect(result.results.map((r) => r.url)).toEqual(['https://www.pendu3d.com/']);
  });
  it('uses the fallback provider when the primary search endpoint is unreachable', async () => {
    const page = await searchWeb('model', {
      read: async (url) => {
        if (url.includes('duckduckgo')) throw new Error('WEB_HTTP_503');
        return {
          url,
          text: '<li class="b_algo"><h2><a href="https://huggingface.co/Org/Model">Model</a></h2></li>',
          contentType: 'text/html',
          status: 200,
        };
      },
    });
    expect(page.provider).toBe('bing-html');
    expect(page.results[0].url).toBe('https://huggingface.co/Org/Model');
  });
  it.each(['192.88.99.1', '198.51.100.1', '203.0.113.1', '2001:0db8::1', '3fff::1'])(
    'rejects reserved non-public address %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(false);
    }
  );
  it('extracts real search links and rejects a blocked search as an empty success', async () => {
    const html =
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhuggingface.co%2FOrg%2FModel">Model &amp; weights</a><a class="result__snippet">Pinned weights</a>';
    expect(parseSearchResults(html)[0]).toMatchObject({
      title: 'Model & weights',
      url: 'https://huggingface.co/Org/Model',
      snippet: 'Pinned weights',
    });
    const page = await searchWeb('model', {
      read: async (url) =>
        String(url).includes('duckduckgo')
          ? {
              url: String(url),
              text: '<form id="challenge-form">Verify human</form>',
              contentType: 'text/html',
              status: 200,
            }
          : {
              url: String(url),
              text: '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9odWdnaW5nZmFjZS5jby9PcmcvTW9kZWw=">Model</a></h2><div class="b_caption"><p>Verified source</p></div></li>',
              contentType: 'text/html',
              status: 200,
            },
    });
    expect(page.provider).toBe('bing-html');
    expect(page.results[0].url).toBe('https://huggingface.co/Org/Model');
  });
  it('unwraps provider redirects from Bing search results', () => {
    expect(
      parseBingSearchResults(
        '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9odWdnaW5nZmFjZS5jby9PcmcvTW9kZWw=">Model</a></h2></li>'
      )[0].url
    ).toBe('https://huggingface.co/Org/Model');
  });
  it('returns readable page text, bounded output and source links without executing scripts', () => {
    const page = readablePage(
      '<title>Guide</title><script>steal()</script><style>hide</style><p>Install &amp; verify</p><a href="/models">Models</a>',
      'https://example.org/guide',
      12000
    );
    expect(page.text).toContain('Install & verify');
    expect(page.text).not.toContain('steal');
    expect(page.links[0].url).toBe('https://example.org/models');
    expect(readablePage('x'.repeat(40), 'https://example.org', 20)).toMatchObject({
      truncated: true,
      text: 'x'.repeat(20),
    });
  });
  it('blocks local addresses, mapped IPv6 and credential URLs', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.1.32',
      '169.254.169.254',
      '192.168.1.1',
      '100.64.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      'fc00::1',
    ])
      expect(isPublicAddress(address)).toBe(false);
    expect(isPublicAddress('1.1.1.1')).toBe(true);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    for (const url of [
      'file:///C:/secret',
      'https://user:secret@example.org/',
      'http://localhost/',
      'http://127.0.0.1/',
      'http://example.org:8000/',
    ])
      expect(() => validatePublicUrl(url)).toThrow();
  });
});
