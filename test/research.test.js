/**
 * Web research: Google News RSS parsing, provider selection and honest
 * degradation when research fails.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildResearchQuery,
  decodeXmlEntities,
  parseGoogleNewsRss,
  researchMarket,
  resolveResearchProvider,
} from '../src/research.js';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test</title>
<item>
  <title>Bitcoin tops 100 000 dollars - The Journal</title>
  <link>https://news.google.com/rss/articles/abc123?oc=5</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
  <source url="https://thejournal.example">The Journal</source>
</item>
<item>
  <title><![CDATA[The Fed &amp; rates: what Powell says]]></title>
  <link>https://news.google.com/rss/articles/def456?oc=5</link>
  <pubDate>Thu, 18 Dec 2026 17:00:00 GMT</pubDate>
  <source url="https://agency.example">Agency &amp; Co</source>
</item>
<item>
  <title>Duplicate - The Journal</title>
  <link>https://news.google.com/rss/articles/abc123?oc=5</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
  <source>The Journal</source>
</item>
<item>
  <title>Dangerous link</title>
  <link>javascript:alert(1)</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
</item>
<item>
  <title>Third article - Media</title>
  <link>https://news.google.com/rss/articles/ghi789?oc=5</link>
  <pubDate>invalid date</pubDate>
</item>
</channel></rss>`;

test('the Google News RSS feed is parsed, cleaned and bounded', () => {
  const sources = parseGoogleNewsRss(RSS, 6);
  assert.equal(sources.length, 3, 'the duplicate and the javascript: link are dropped');
  assert.equal(sources[0].title, 'Bitcoin tops 100 000 dollars');
  assert.equal(sources[0].source, 'The Journal');
  assert.equal(sources[0].url, 'https://news.google.com/rss/articles/abc123?oc=5');
  assert.equal(sources[0].publishedAt, '2026-12-19T08:30:00.000Z');

  assert.equal(sources[1].title, 'The Fed & rates: what Powell says');
  assert.equal(sources[1].source, 'Agency & Co');

  assert.equal(sources[2].publishedAt, null);
  assert.equal(parseGoogleNewsRss(RSS, 1).length, 1);
  assert.deepEqual(parseGoogleNewsRss('', 5), []);
});

test('numeric and named XML entities are decoded', () => {
  assert.equal(decodeXmlEntities('A &amp; B &#39;ok&#39; &#x20AC;'), "A & B 'ok' €");
});

test('the research query is derived from the market question', () => {
  assert.equal(buildResearchQuery({ question: 'Will Bitcoin reach $100,000 by December 31?' }), 'Bitcoin reach $100,000 by December 31');
  assert.equal(buildResearchQuery({ question: 'Who will win the 2028 election?' }), 'win the 2028 election');
  assert.equal(buildResearchQuery({ question: 'Short?' }), 'Short');
  assert.ok(buildResearchQuery({ question: `Will ${'a'.repeat(300)}?` }).length <= 140);
});

test('the research provider follows available keys', () => {
  assert.equal(resolveResearchProvider({}).id, 'google');
  assert.equal(resolveResearchProvider({ BRAVE_SEARCH_API_KEY: 'x' }).id, 'brave');
  assert.equal(resolveResearchProvider({ WEBZ_API_TOKEN: 'x' }).id, 'webz');
  assert.equal(resolveResearchProvider({ WEBZ_API_TOKEN: 'x', BRAVE_SEARCH_API_KEY: 'y' }).id, 'webz');

  const previous = process.env.NEWS_PROVIDER;
  try {
    process.env.NEWS_PROVIDER = 'brave';
    const missing = resolveResearchProvider({});
    assert.equal(missing.id, 'brave');
    assert.match(missing.error, /BRAVE_SEARCH_API_KEY/);
  } finally {
    if (previous === undefined) delete process.env.NEWS_PROVIDER;
    else process.env.NEWS_PROVIDER = previous;
  }
});

test('researchMarket returns sources or an explicit error, without throwing', async () => {
  const market = { question: 'Will Bitcoin reach $100,000?' };
  const ok = await researchMarket(market, {
    limit: 3,
    deps: { getText: async () => RSS },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'google');
  assert.equal(ok.providerLabel, 'Google News');
  assert.equal(ok.sources.length, 3);
  assert.equal(ok.query, 'Bitcoin reach $100,000');

  const failed = await researchMarket(market, {
    limit: 3,
    deps: {
      getText: async () => {
        throw new Error('network down');
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.sources, []);
  assert.match(failed.error, /network down/);
});
