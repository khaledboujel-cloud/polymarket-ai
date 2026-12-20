/**
 * Couche HTTP (zéro dépendance) pour parler aux API Polymarket.
 *
 * Deux problèmes réels que ce fichier règle :
 *
 * 1. DNS. En France, certains FAI (et filtres parentaux) redirigent
 *    polymarket.com vers une page « offre illégale » (ANJ). La connexion TLS
 *    échoue alors avec une erreur de certificat incompréhensible. On résout
 *    donc les hôtes par DNS-over-HTTPS (Cloudflare puis Google) AVANT de
 *    connecter, avec repli sur le DNS système. C'est le comportement par
 *    défaut : aucune option à passer.
 *
 * 2. Erreurs. Un « fetch failed » ne dit rien. Ici on remonte le statut HTTP,
 *    le corps de la réponse et une piste de diagnostic.
 */
import http from 'node:http';
import https from 'node:https';

const DEFAULT_TIMEOUT_MS = Number(process.env.POLYMARKET_TIMEOUT_MS || 20_000);
const USER_AGENT = 'polymarket-predict/1.0 (+cli; node)';
const DNS_TTL_MS = 10 * 60_000;

/** Fournisseurs DoH essayés dans l'ordre (joignables par IP, donc non filtrés). */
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
 * Surcharge manuelle optionnelle : POLYMARKET_RESOLVE="host=ip,host=ip".
 * Prioritaire sur le DoH (utile si un CDN change ou en réseau d'entreprise).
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
 * Schéma, port et SNI d'une URL. Les hôtes distants gardent HTTPS/443 ; une
 * URL locale explicite (http://127.0.0.1:11434/v1) garde son schéma et son port.
 */
export function endpointFor(rawUrl) {
  const target = new URL(rawUrl);
  const secure = target.protocol !== 'http:';
  return {
    secure,
    host: target.hostname,
    port: target.port ? Number(target.port) : secure ? 443 : 80,
    // Node refuse un SNI qui est une IP (et le signale) : on ne l'envoie pas.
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

/** Requête DoH JSON (RFC 8484 en mode ?dns-json, comme Cloudflare/Google). */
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
            return record ? resolve(record.data) : reject(new Error('DoH sans enregistrement A'));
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
 * Résout un hôte : override explicite → cache → DoH → DNS système (null).
 * @returns {Promise<string|null>} IP ou null si on laisse Node résoudre.
 */
async function resolveHost(hostname) {
  const overrides = resolveOverrides();
  if (overrides[hostname]) return overrides[hostname];

  // Une IP (ou localhost) n'a rien à résoudre : le DoH ne sert qu'aux noms.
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
      // Fournisseur suivant.
    }
  }

  if (mode === 'doh') {
    throw new HttpError(`Résolution DoH impossible pour ${hostname}`, {
      url: `https://${hostname}`,
      code: 'DOH_FAILED',
      hint: 'Essayez POLYMARKET_DNS=system ou vérifiez votre connexion.',
    });
  }
  return null; // repli silencieux sur le DNS système
}

function networkHint(host, err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  const suspicious = /CERT|SSL|TLS|certificate|self.signed|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up/i.test(
    `${code} ${msg}`,
  );
  if (!suspicious) return null;
  return (
    `Connexion à ${host} impossible ou non fiable (${code || msg}).\n` +
    `Cause fréquente en France : le DNS du FAI renvoie une page de blocage ANJ ("offre illégale").\n` +
    `L'outil tente déjà un DNS-over-HTTPS. Vous pouvez forcer les IP réelles :\n` +
    `  nslookup ${host} 1.1.1.1\n` +
    `  POLYMARKET_RESOLVE="${host}=<ip>" node src/index.js "votre question"`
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
      req.destroy(new HttpError(`Délai dépassé après ${timeoutMs} ms`, { url, code: 'ETIMEDOUT' })),
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function requestRaw(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, method = 'GET', payload = null, headers = {}, accept = 'application/json' }) {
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

      throw new HttpError(`HTTP ${res.status} sur ${target.host}`, {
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

  throw new HttpError(`Échec de la requête vers ${target.host} : ${lastError?.message || 'erreur inconnue'}`, {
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
    throw new HttpError('Réponse non-JSON reçue', {
      url,
      status: res.status,
      body: res.body.slice(0, 300),
      hint: 'Page HTML inattendue (proxy, blocage DNS ou panne de l\'API).',
    });
  }
}

/** GET JSON avec un retry léger sur 429/5xx et sur erreurs réseau. */
export async function getJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1, headers = {} } = {}) {
  return requestJson(url, { timeoutMs, retries, method: 'GET', headers });
}

/** GET texte brut (flux RSS, XML) avec la même résolution DoH et les mêmes reprises. */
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

/** POST JSON (API compatibles OpenAI). */
export async function postJson(url, payload, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 0, headers = {} } = {}) {
  return requestJson(url, { timeoutMs, retries, method: 'POST', payload, headers });
}

/** Comme getJson mais renvoie null sur 4xx (endpoint optionnel indisponible). */
export async function tryGetJson(url, options) {
  try {
    return await getJson(url, options);
  } catch (err) {
    if (err instanceof HttpError && err.status && err.status < 500) return null;
    throw err;
  }
}
