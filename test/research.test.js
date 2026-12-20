/**
 * Recherche web : parsing RSS Google Actualités, choix du fournisseur et
 * dégradation honnête quand la recherche échoue.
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
  <title>Bitcoin dépasse 100 000 dollars - Le Journal</title>
  <link>https://news.google.com/rss/articles/abc123?oc=5</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
  <source url="https://lejournal.example">Le Journal</source>
</item>
<item>
  <title><![CDATA[La Fed &amp; les taux : ce que dit Powell]]></title>
  <link>https://news.google.com/rss/articles/def456?oc=5</link>
  <pubDate>Thu, 18 Dec 2026 17:00:00 GMT</pubDate>
  <source url="https://agence.example">Agence &amp; Co</source>
</item>
<item>
  <title>Doublon - Le Journal</title>
  <link>https://news.google.com/rss/articles/abc123?oc=5</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
  <source>Le Journal</source>
</item>
<item>
  <title>Lien dangereux</title>
  <link>javascript:alert(1)</link>
  <pubDate>Fri, 19 Dec 2026 08:30:00 GMT</pubDate>
</item>
<item>
  <title>Troisième article - Média</title>
  <link>https://news.google.com/rss/articles/ghi789?oc=5</link>
  <pubDate>date invalide</pubDate>
</item>
</channel></rss>`;

test('le RSS Google Actualités est parsé, nettoyé et borné', () => {
  const sources = parseGoogleNewsRss(RSS, 6);
  assert.equal(sources.length, 3, 'le doublon et le lien javascript: sont écartés');
  assert.equal(sources[0].title, 'Bitcoin dépasse 100 000 dollars');
  assert.equal(sources[0].source, 'Le Journal');
  assert.equal(sources[0].url, 'https://news.google.com/rss/articles/abc123?oc=5');
  assert.equal(sources[0].publishedAt, '2026-12-19T08:30:00.000Z');

  assert.equal(sources[1].title, 'La Fed & les taux : ce que dit Powell');
  assert.equal(sources[1].source, 'Agence & Co');

  assert.equal(sources[2].publishedAt, null);
  assert.equal(parseGoogleNewsRss(RSS, 1).length, 1);
  assert.deepEqual(parseGoogleNewsRss('', 5), []);
});

test('les entités XML numériques et nommées sont décodées', () => {
  assert.equal(decodeXmlEntities('A &amp; B &#39;ok&#39; &#x20AC;'), "A & B 'ok' €");
});

test('la requête de recherche est dérivée de la question du marché', () => {
  assert.equal(buildResearchQuery({ question: 'Will Bitcoin reach $100,000 by December 31?' }), 'Bitcoin reach $100,000 by December 31');
  assert.equal(buildResearchQuery({ question: 'Who will win the 2028 election?' }), 'win the 2028 election');
  assert.equal(buildResearchQuery({ question: 'Short?' }), 'Short');
  assert.ok(buildResearchQuery({ question: `Will ${'a'.repeat(300)}?` }).length <= 140);
});

test('le fournisseur de recherche suit les clés disponibles', () => {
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

test('researchMarket renvoie des sources ou une erreur explicite, sans lever', async () => {
  const market = { question: 'Will Bitcoin reach $100,000?' };
  const ok = await researchMarket(market, {
    limit: 3,
    deps: { getText: async () => RSS },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'google');
  assert.equal(ok.providerLabel, 'Google Actualités');
  assert.equal(ok.sources.length, 3);
  assert.equal(ok.query, 'Bitcoin reach $100,000');

  const failed = await researchMarket(market, {
    limit: 3,
    deps: {
      getText: async () => {
        throw new Error('réseau coupé');
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.sources, []);
  assert.match(failed.error, /réseau coupé/);
});
