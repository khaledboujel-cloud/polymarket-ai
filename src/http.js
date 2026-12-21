/**
 * HTTP layer (zero dependency) for talking to Polymarket APIs.
 *
 * Two real problems this file solves:
 *
 * 1. DNS. In France, some ISPs (and parental filters) redirect
 *    polymarket.com to an "illegal offering" page (ANJ). The TLS connection
 *    then fails with a confusing certificate error. We therefore resolve
 *    hosts via DNS-over-HTTPS (Cloudflare then Google) BEFORE connecting,
 *    with fallback to system DNS. This is the default behavior: no option needed.
 *
 * 2. Errors. A "fetch failed" says nothing. Here we surface HTTP status,
 *    response body and a diagnostic hint.
 */
import http from 'node:http';
import https from 'node:https';

const DEFAULT_TIMEOUT_MS = Number(process.env.POLYMARKET_TIMEOUT_MS || 20_000);
const USER_AGENT = 'polymarket-predict/1.0 (+cli; node)';
const DNS_TTL_MS = 10 * 60_000;

/** DoH providers tried in order (reachable by IP, therefore unfiltered). */
const DOH_PROVIDERS = [
  { ip: '1.1.1.1', host: 'cloudflare-dns.com' },
  { ip: '8.8.8.8', host: 'dns.google' },
];

const dnsCache = new Map(); // host → { ip, at }

export class HttpError extends Error {
  constructor(message, { url, status = null, body = null, code = null, hint = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.url = url;
    this.status = status;
    this.body = body;
    this.code = code;
    this.hint = hint;
  }
}

/**
 * Optional manual override: POLYMARKET_RESOLVE="host=ip,host=ip".
 * Takes priority over DoH (useful if a CDN changes or on corporate networks).
 */
export function resolveOverrides(raw = process.env.POLYMARKET_RESOLVE) {
  const map = {};
  if (!raw) return map;
  for (const pair of String(raw).split(',')) {
    const [host, ip] = pair.split('=').map((s) => (s || '').trim());
    if (host && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip || '')) map[host] = ip;
  }
  return map;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Scheme, port and SNI for a URL. Remote hosts keep HTTPS/443; an explicit
 * local URL (http://127.0.0.1:11434/v1) keeps its scheme and port.
 */
export function endpointFor(rawUrl) {
  const target = new URL(rawUrl);
  const secure = target.protocol !== 'http:';
  return {
    secure,
    host: target.hostname,
    port: target.port ? Number(target.port) : secure ? 443 : 80,
    // Node rejects an SNI that is an IP (and warns): do not send it.
    servername: secure && !IPV4.test(target.hostname) ? target.hostname : undefined,
  };
}

function dnsMode() {
  return (process.env.POLYMARKET_DNS || 'auto').toLowerCase();
}

function fixedLookup(ip) {
  return (hostname, options, callback) => {
    if (options && options.all) return callback(null, [{ address: ip, family: 4 }]);
    return callback(null, ip, 4);
  };
}

/** DoH JSON query (RFC 8484 in ?dns-json mode, like Cloudflare/Google). */
function dohQuery(provider, name, { timeoutMs = 3500 } = {}) {
  return new Promise((resolve, reject) => {
    const path = `/dns-query?name=${encodeURIComponent(name)}&type=A`;
    const req = https.request(
      {
        host: provider.ip,
        path,
        method: 'GET',
        servername: provider.host,
        lookup: fixedLookup(provider.ip),
        headers: {
          host: provider.host,
          accept: 'application/dns-json',
          'user-agent': USER_AGENT,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`DoH HTTP ${res.statusCode}`));
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const answer = Array.isArray(data.Answer) ? data.Answer : [];
            const record = answer.find((a) => a.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(a.data));
            return record ? resolve(record.data) : reject(new Error('DoH returned no A record'));
          } catch (err) {
            return reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('DoH timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Resolve a host: explicit override → cache → DoH → system DNS (null).
 * @returns {Promise<string|null>} IP, or null to let Node resolve it.
 */
async function resolveHost(hostname) {
  const overrides = resolveOverrides();
  if (overrides[hostname]) return overrides[hostname];

  // An IP (or localhost) needs no resolution: DoH is only for names.
  if (IPV4.test(hostname) || hostname === 'localhost') return null;

  const cached = dnsCache.get(hostname);
  if (cached && Date.now() - cached.at < DNS_TTL_MS) return cached.ip;

  const mode = dnsMode();
  if (mode === 'system') return null;

  for (const provider of DOH_PROVIDERS) {
    try {
      const ip = await dohQuery(provider, hostname);
      dnsCache.set(hostname, { ip, at: Date.now() });
      return ip;
    } catch {
      // Try the next provider.
    }
  }

  if (mode === 'doh') {
    throw new HttpError(`DoH resolution failed for ${hostname}`, {
      url: `https://${hostname}`,
      code: 'DOH_FAILED',
      hint: 'Try POLYMARKET_DNS=system or check your connection.',
    });
  }
  return null; // silent fallback to system DNS
}

function networkHint(host, err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  const suspicious = /CERT|SSL|TLS|certificate|self.signed|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up/i.test(
    `${code} ${msg}`,
  );
  if (!suspicious) return null;
  return (
    `Could not connect to ${host} or connection is untrusted (${code || msg}).\n` +
    `Common cause in France: ISP DNS returns an ANJ block page ("illegal offering").\n` +
    `The tool already tries DNS-over-HTTPS. You can force the real IPs:\n` +
    `  nslookup ${host} 1.1.1.1\n` +
    `  POLYMARKET_RESOLVE="${host}=<ip>" node src/index.js "your question"`
  );
}

function requestOnce(url, { timeoutMs, ip, method = 'GET', payload = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const { secure, port, servername } = endpointFor(url);
    const body = payload ? Buffer.from(JSON.stringify(payload), 'utf8') : null;
    const req = (secure ? https : http).request(
      {
        host: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method,
        servername,
        lookup: ip ? fixedLookup(ip) : undefined,
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          'accept-encoding': 'identity',
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () =>
      req.destroy(new HttpError(`Timed out after ${timeoutMs} ms`, { url, code: 'ETIMEDOUT' })),
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True inside Cloudflare Workers (Sites hosting): use the runtime fetch. */
function isWorkersRuntime() {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

async function requestRawWorkers(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, method = 'GET', payload = null, headers = {}, accept = 'application/json' }) {
  const target = new URL(url);
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          accept,
          'user-agent': USER_AGENT,
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });
      const body = await res.text();
      clearTimeout(timer);
      if (res.status >= 200 && res.status < 300) {
        return { body, status: res.status, headers: Object.fromEntries(res.headers) };
      }
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        lastError = new HttpError(`HTTP ${res.status}`, { url, status: res.status, body: body.slice(0, 300) });
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw new HttpError(`HTTP ${res.status} on ${target.host}`, {
        url,
        status: res.status,
        body: body.slice(0, 300),
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof HttpError && err.status) throw err;
      lastError = err;
      if (attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
    }
  }
  throw new HttpError(`Request to ${target.host} failed: ${lastError?.message || 'unknown error'}`, {
    url,
    code: lastError?.code || null,
    hint: null,
  });
}

async function requestRaw(url, options) {
  if (isWorkersRuntime()) return requestRawWorkers(url, options);
  return requestRawNode(url, options);
}

async function requestRawNode(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, method = 'GET', payload = null, headers = {}, accept = 'application/json' }) {
  const target = new URL(url);
  const ip = await resolveHost(target.hostname);
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await requestOnce(url, {
        timeoutMs,
        ip,
        method,
        payload,
        headers: { accept, ...headers },
      });
      const ok = res.status >= 200 && res.status < 300;

      if (ok) return { body: res.body, status: res.status, headers: res.headers };

      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        lastError = new HttpError(`HTTP ${res.status}`, { url, status: res.status, body: res.body.slice(0, 300) });
        await sleep(500 * (attempt + 1));
        continue;
      }

      throw new HttpError(`HTTP ${res.status} on ${target.host}`, {
        url,
        status: res.status,
        body: res.body.slice(0, 300),
      });
    } catch (err) {
      if (err instanceof HttpError && err.status) throw err;
      lastError = err;
      if (attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
    }
  }

  throw new HttpError(`Request to ${target.host} failed: ${lastError?.message || 'unknown error'}`, {
    url,
    code: lastError?.code || null,
    hint: networkHint(target.host, lastError),
  });
}

async function requestJson(url, options) {
  const res = await requestRaw(url, options);
  try {
    return JSON.parse(res.body);
  } catch {
    throw new HttpError('Non-JSON response received', {
      url,
      status: res.status,
      body: res.body.slice(0, 300),
      hint: 'Unexpected HTML page (proxy, DNS block, or API outage).',
    });
  }
}

/** GET JSON with light retry on 429/5xx and network errors. */
export async function getJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, headers = {} } = {}) {
  return requestJson(url, { timeoutMs, retries, method: 'GET', headers });
}

/** GET raw text (RSS/XML feed) with the same DoH resolution and retries. */
export async function getText(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, headers = {} } = {}) {
  const res = await requestRaw(url, {
    timeoutMs,
    retries,
    method: 'GET',
    headers,
    accept: 'application/rss+xml, application/xml, text/xml, */*',
  });
  return res.body;
}

/** POST JSON (OpenAI-compatible APIs). */
export async function postJson(url, payload, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 0, headers = {} } = {}) {
  return requestJson(url, { timeoutMs, retries, method: 'POST', payload, headers });
}

/** Like getJson but returns null on 4xx (optional endpoint unavailable). */
export async function tryGetJson(url, options) {
  try {
    return await getJson(url, options);
  } catch (err) {
    if (err instanceof HttpError && err.status && err.status < 500) return null;
    throw err;
  }
}
