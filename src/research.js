/**
 * Recherche web / actualités pour éclairer l'estimation IA.
 *
 * Fournisseur par défaut : Google Actualités RSS — public, sans clé.
 * Fournisseurs optionnels si une clé est présente : Brave Search (news) ou
 * Webz.io News Search. La recherche ne lève jamais : une panne est renvoyée
 * telle quelle pour que la prédiction puisse la mentionner honnêtement.
 */
import { newsProvider, researchLimit } from './config.js';
import { getJson, getText } from './http.js';

const PROVIDER_LABELS = {
  google: 'Google Actualités',
  brave: 'Brave Search',
  webz: 'Webz.io',
};

/** Requête de recherche dérivée de la question du marché. */
export function buildResearchQuery(market) {
  let q = String(market?.question || '').replace(/\s+/g, ' ').trim();
  q = q.replace(/^(will|does|do|is|are|who will|which|can|could|would|should)\s+/i, '');
  q = q.replace(/\?+$/g, '').replace(/\s+/g, ' ').trim();
  if (q.length > 140) q = q.slice(0, 140).trim();
  return q || String(market?.question || '').trim();
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Décode les entités XML/HTML courantes (y compris numériques). */
export function decodeXmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  });
}

function stripCdata(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .trim();
}

function tagText(block, tag) {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? decodeXmlEntities(stripCdata(match[1])).replace(/\s+/g, ' ').trim() : '';
}

function safeUrl(url) {
  try {
    const parsed = new URL(String(url).trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function isoDate(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Parse un flux RSS Google Actualités en sources normalisées. */
export function parseGoogleNewsRss(xml, limit = 6) {
  const blocks = String(xml || '').match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];
  const seen = new Set();
  const out = [];

  for (const block of blocks) {
    if (out.length >= limit) break;
    const url = safeUrl(tagText(block, 'link'));
    if (!url) continue;
    const sourceMatch = block.match(/<source(?:\s[^>]*)?>([\s\S]*?)<\/source>/i);
    const source = sourceMatch
      ? decodeXmlEntities(stripCdata(sourceMatch[1])).replace(/\s+/g, ' ').trim() || null
      : null;
    let title = tagText(block, 'title');
    if (!title) continue;
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: title.slice(0, 240),
      url,
      source: source ? source.slice(0, 80) : null,
      publishedAt: isoDate(tagText(block, 'pubDate')),
    });
  }
  return out;
}

/** Choisit le fournisseur effectif selon la configuration et les clés présentes. */
export function resolveResearchProvider(env = process.env) {
  const requested = newsProvider();
  if (requested === 'brave') {
    return env.BRAVE_SEARCH_API_KEY
      ? { id: 'brave', label: PROVIDER_LABELS.brave }
      : { id: 'brave', label: PROVIDER_LABELS.brave, error: 'BRAVE_SEARCH_API_KEY manquante.' };
  }
  if (requested === 'webz') {
    return env.WEBZ_API_TOKEN
      ? { id: 'webz', label: PROVIDER_LABELS.webz }
      : { id: 'webz', label: PROVIDER_LABELS.webz, error: 'WEBZ_API_TOKEN manquant.' };
  }
  if (requested === 'google') return { id: 'google', label: PROVIDER_LABELS.google };
  // auto : la première clé disponible, sinon Google Actualités (sans clé).
  if (env.WEBZ_API_TOKEN) return { id: 'webz', label: PROVIDER_LABELS.webz };
  if (env.BRAVE_SEARCH_API_KEY) return { id: 'brave', label: PROVIDER_LABELS.brave };
  return { id: 'google', label: PROVIDER_LABELS.google };
}

async function fetchGoogleNews(query, limit, deps) {
  const url =
    `https://news.google.com/rss/search?q=${encodeURIComponent(query)}` +
    '&hl=en-US&gl=US&ceid=US:en';
  const xml = await deps.getText(url, { timeoutMs: 12_000 });
  return parseGoogleNewsRss(xml, limit);
}

async function fetchBrave(query, limit, token, deps) {
  const data = await deps.getJson(
    `https://api.search.brave.com/res/v1/news/search?q=${encodeURIComponent(query)}&count=${limit}`,
    { timeoutMs: 12_000, headers: { 'x-subscription-token': token } },
  );
  const results = Array.isArray(data?.results) ? data.results : [];
  return results
    .slice(0, limit)
    .map((r) => ({
      title: String(r.title || '').trim().slice(0, 240),
      url: safeUrl(r.url),
      source: (r.source || r.meta_url?.hostname || 'Brave Search').toString().slice(0, 80),
      publishedAt: isoDate(r.page_age || r.age || null),
    }))
    .filter((s) => s.title && s.url);
}

async function fetchWebz(query, limit, token, deps) {
  const data = await deps.getJson(
    `https://api.webz.io/v1/news/?token=${encodeURIComponent(token)}&q=${encodeURIComponent(query)}&size=${limit}`,
    { timeoutMs: 12_000 },
  );
  const list = Array.isArray(data?.posts)
    ? data.posts
    : Array.isArray(data?.results)
      ? data.results
      : [];
  return list
    .slice(0, limit)
    .map((p) => ({
      title: String(p.title || '').trim().slice(0, 240),
      url: safeUrl(p.url),
      source: (p.thread?.site || p.domain || 'Webz.io').toString().slice(0, 80),
      publishedAt: isoDate(p.published || p.crawled || null),
    }))
    .filter((s) => s.title && s.url);
}

/**
 * Recherche des actualités pour un marché.
 * @returns {Promise<{ok: boolean, provider: string, providerLabel: string, query: string,
 *   sources: Array<{title: string, url: string, source: string|null, publishedAt: string|null}>,
 *   error?: string, fetchedAt: string}>}
 */
export async function researchMarket(market, { limit = researchLimit(), deps = {}, env = process.env } = {}) {
  const query = buildResearchQuery(market);
  const provider = resolveResearchProvider(env);
  const base = {
    provider: provider.id,
    providerLabel: provider.label,
    query,
    fetchedAt: new Date().toISOString(),
  };
  if (!query) return { ...base, ok: true, sources: [] };
  if (provider.error) return { ...base, ok: false, sources: [], error: provider.error };

  const api = { getJson, getText, ...deps };
  try {
    let sources;
    if (provider.id === 'brave') sources = await fetchBrave(query, limit, env.BRAVE_SEARCH_API_KEY, api);
    else if (provider.id === 'webz') sources = await fetchWebz(query, limit, env.WEBZ_API_TOKEN, api);
    else sources = await fetchGoogleNews(query, limit, api);
    return { ...base, ok: true, sources };
  } catch (err) {
    return { ...base, ok: false, sources: [], error: err?.message || 'recherche indisponible' };
  }
}
