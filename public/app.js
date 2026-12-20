/* Tableau de bord « IA vs foule » — aucune dépendance, CSP self, mobile-first.
 * Toutes les données venant de l'API sont insérées via textContent / attributs
 * (jamais innerHTML), et aucune ressource externe n'est chargée. */

const appRoot = document.getElementById('app');
const SVG_NS = 'http://www.w3.org/2000/svg';
let renderSeq = 0;
let pollTimer = null;

/* ------------------------------------------------------------------ */
/* Helpers DOM                                                         */
/* ------------------------------------------------------------------ */

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(node, child);
    else if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  appendChildren(node, children);
  return node;
}

function s(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(key, String(value));
  }
  appendChildren(node, children);
  return node;
}

/* ------------------------------------------------------------------ */
/* Formatage français                                                  */
/* ------------------------------------------------------------------ */

const fmtInt = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
const fmt1 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
const fmt3 = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function pct(value, digits = 0) {
  if (!isNum(value)) return '—';
  const points = value * 100;
  const n = digits === 0 ? fmtInt.format(points) : new Intl.NumberFormat('fr-FR', { maximumFractionDigits: digits }).format(points);
  return `${n} %`;
}

function pts(value) {
  if (!isNum(value)) return '—';
  const rounded = Math.round(value * 1000) / 10;
  const sign = rounded > 0 ? '+' : rounded < 0 ? '−' : '';
  return `${sign}${fmt1.format(Math.abs(rounded))} pts`;
}

function absPts(value) {
  if (!isNum(value)) return '—';
  return `${fmt1.format(Math.round(value * 1000) / 10)} pts`;
}

function brier(value) {
  return isNum(value) ? fmt3.format(value) : '—';
}

function signedBrier(value) {
  if (!isNum(value)) return '—';
  const rounded = Math.round(value * 1000) / 1000;
  if (rounded === 0) return '0,000';
  return `${rounded > 0 ? '+' : '−'}${fmt3.format(Math.abs(rounded))}`;
}

function money(value) {
  if (!isNum(value)) return '—';
  const fmt = (n, unit) => `${fmt1.format(n)} ${unit}`;
  if (value >= 1e9) return fmt(value / 1e9, 'Md$');
  if (value >= 1e6) return fmt(value / 1e6, 'M$');
  if (value >= 1e3) return `${fmtInt.format(value / 1e3)} k$`;
  return `${fmtInt.format(value)} $`;
}

function parseDate(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function dateShort(iso) {
  const d = parseDate(iso);
  if (!d) return 'date inconnue';
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' }).format(d);
}

function dateLong(iso) {
  const d = parseDate(iso);
  if (!d) return 'date inconnue';
  const day = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' }).format(d);
  return `${day} à ${time}`;
}

function timeAgo(iso) {
  const d = parseDate(iso);
  if (!d) return '';
  const diff = Math.max(0, Date.now() - d.getTime());
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "à l'instant";
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `il y a ${hours} h`;
  const days = Math.floor(hours / 24);
  return `il y a ${days} j`;
}

function daysUntil(iso) {
  const d = parseDate(iso);
  if (!d) return 'échéance inconnue';
  const days = Math.ceil((d.getTime() - Date.now()) / 86_400_000);
  if (days > 1) return `dans ${days} jours`;
  if (days === 1) return 'dans 1 jour';
  if (days === 0) return "aujourd'hui";
  return 'échéance dépassée';
}

function safeHttpUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function safePolymarketUrl(url) {
  const safe = safeHttpUrl(url);
  if (!safe) return null;
  try {
    const { hostname, protocol } = new URL(safe);
    return protocol === 'https:' && (hostname === 'polymarket.com' || hostname.endsWith('.polymarket.com'))
      ? safe
      : null;
  } catch {
    return null;
  }
}

function issueWord(market) {
  return market.isYesNo ? 'OUI' : market.outcomeLabel || 'Issue 1';
}

function resolvedWord(market, outcome) {
  if (market.isYesNo) return outcome === 1 ? 'OUI' : 'NON';
  return outcome === 1 ? market.outcomeLabel || 'Issue 1' : market.otherOutcomeLabel || 'Issue 2';
}

function confidenceText(conf, reported = true) {
  if (!reported || !isNum(conf)) return 'Confiance n.d.';
  return `Confiance ${Math.round(conf * 100)}/100`;
}

function confidenceWord(conf) {
  if (!isNum(conf)) return '';
  if (conf >= 0.7) return 'élevée';
  if (conf >= 0.45) return 'modérée';
  return 'faible';
}

/* ------------------------------------------------------------------ */
/* API et navigation                                                   */
/* ------------------------------------------------------------------ */

async function api(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } });
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* réponse illisible */
  }
  if (!response.ok || !data || data.ok === false) {
    const err = new Error(data?.error || `Le serveur a répondu ${response.status}.`);
    err.status = response.status;
    err.hint = data?.hint || null;
    throw err;
  }
  return data;
}

function setActiveNav(path) {
  for (const link of document.querySelectorAll('.nav a[data-nav]')) {
    const active = link.dataset.nav === path;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function navigate(path) {
  history.pushState({}, '', path);
  window.scrollTo({ top: 0, behavior: 'auto' });
  renderRoute();
}

function clearPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

/* ------------------------------------------------------------------ */
/* Composants partagés                                                 */
/* ------------------------------------------------------------------ */

function pill(text, cls = 'pill') {
  return h('span', { class: cls }, text);
}

function aiBadge(llm) {
  return h(
    'span',
    { class: `ai-badge ${llm?.configured ? 'on' : 'off'}` },
    llm?.configured ? `IA active · ${llm.model}` : 'IA non configurée',
  );
}

function edgeBadge(edge, extra = '') {
  if (!isNum(edge)) return h('span', { class: 'edge-badge edge-flat' }, '—');
  const cls = Math.abs(edge) < 0.005 ? 'edge-flat' : edge > 0 ? 'edge-up' : 'edge-down';
  const arrow = Math.abs(edge) < 0.005 ? '' : edge > 0 ? '↑ ' : '↓ ';
  return h('span', { class: `edge-badge ${cls} ${extra}`.trim() }, `${arrow}${pts(edge)}`);
}

function edgeDirectionText(edge, label) {
  if (!isNum(edge)) return '';
  if (Math.abs(edge) < 0.005) return 'IA alignée avec le marché';
  return edge > 0
    ? `L'IA juge « ${label} » plus probable que le marché`
    : `L'IA juge « ${label} » moins probable que le marché`;
}

function confidenceMeter(conf) {
  const on = Math.max(0, Math.min(10, Math.round((isNum(conf) ? conf : 0) * 10)));
  const meter = h('span', { class: 'confidence-meter', 'aria-hidden': 'true' });
  for (let i = 0; i < 10; i += 1) meter.appendChild(h('span', { class: `seg${i < on ? ' on' : ''}` }));
  return meter;
}

function confidenceChip(conf, reported = true) {
  return h(
    'span',
    { class: 'chip-conf', title: reported && isNum(conf) ? `Confiance ${confidenceWord(conf)}` : 'Confiance non communiquée par le modèle' },
    confidenceMeter(conf),
    confidenceText(conf, reported),
  );
}

function dualBar(marketP, aiP) {
  const W = 200;
  const clamp = (v) => Math.max(0, Math.min(1, isNum(v) ? v : 0));
  const labels = `Marché ${pct(marketP)}, IA ${isNum(aiP) ? pct(aiP) : 'non estimée'}`;
  return s(
    'svg',
    { class: 'dual-bar', viewBox: `0 0 ${W} 30`, preserveAspectRatio: 'none', role: 'img', 'aria-label': labels },
    s('rect', { class: 'bar-track', x: 0, y: 0, width: W, height: 11, rx: 2 }),
    s('rect', { class: 'bar-fill bar-market', x: 0, y: 0, width: Math.max(clamp(marketP) * W, 2), height: 11, rx: 2 }),
    s('rect', { class: 'bar-track', x: 0, y: 19, width: W, height: 11, rx: 2 }),
    isNum(aiP) ? s('rect', { class: 'bar-fill bar-ai', x: 0, y: 19, width: Math.max(clamp(aiP) * W, 2), height: 11, rx: 2 }) : null,
  );
}

function sparkline(history) {
  const points = (history?.points || []).filter((p) => isNum(p.t) && isNum(p.p));
  if (points.length < 2) return null;
  const W = 110;
  const H = 28;
  const coords = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * W;
      const y = H - 3 - Math.max(0, Math.min(1, p.p)) * (H - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return s(
    'svg',
    { class: 'sparkline', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Évolution du prix sur 7 jours' },
    s('polyline', { points: coords }),
  );
}

function notice(tone, title, ...body) {
  return h(
    'div',
    { class: `notice ${tone}`, role: tone === 'error' ? 'alert' : 'note' },
    h('strong', { class: 'notice-title' }, title),
    ...body.map((b) => (b instanceof Node ? b : h('p', { class: 'notice-body' }, b))),
  );
}

function emptyCard(title, text, ...extra) {
  return h('div', { class: 'empty-card' }, h('strong', null, title), ...(text ? [h('p', null, text)] : []), ...extra);
}

function loadingBlock(text = 'Chargement…') {
  return h('div', { class: 'loading-block', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', null, text));
}

function aiSetupNotice(status, { compact = false } = {}) {
  return h(
    'div',
    { class: 'notice warn', role: 'note' },
    h('strong', { class: 'notice-title' }, 'Estimation IA non configurée — aucune prédiction inventée'),
    h(
      'p',
      { class: 'notice-body' },
      "Aucune clé de modèle de langage n'a été détectée. Les prix, graphiques et actualités Polymarket restent en direct, mais l'IA ne produit aucune probabilité tant qu'aucun modèle n'est branché.",
    ),
    compact
      ? null
      : h(
          'p',
          { class: 'notice-body' },
          'Pour activer l’IA : copiez ',
          h('code', null, '.env.example'),
          ' vers ',
          h('code', null, '.env'),
          ', renseignez ',
          h('code', null, 'LLM_API_KEY'),
          ' (ou un modèle local compatible OpenAI, sans clé, via ',
          h('code', null, 'LLM_BASE_URL'),
          '), puis relancez le serveur.',
        ),
    h('pre', { 'aria-label': 'Configuration LLM minimale' }, 'LLM_API_KEY=sk-...\nLLM_BASE_URL=https://api.openai.com/v1\nLLM_MODEL=gpt-4o-mini'),
    h(
      'p',
      { class: 'notice-body' },
      h('a', { href: '/methodologie' }, 'Voir la méthode et les fournisseurs compatibles →'),
    ),
  );
}

function errorPanel(err, retry = true) {
  return h(
    'div',
    { class: 'error-panel', role: 'alert' },
    h('span', { class: 'error-title' }, 'Impossible de charger cette page.'),
    h('span', { class: 'error-text' }, err?.message || 'Erreur inconnue.'),
    err?.hint ? h('span', { class: 'error-text' }, err.hint) : null,
    retry ? h('button', { type: 'button', class: 'retry-btn', onClick: () => renderRoute() }, 'Réessayer') : null,
  );
}

function disclaimerBlock() {
  return h(
    'aside',
    { class: 'notice info', role: 'note' },
    h('strong', { class: 'notice-title' }, "Ceci n'est pas un conseil financier."),
    h(
      'p',
      { class: 'notice-body' },
      "Une probabilité est une opinion, pas une certitude. Ce site ne passe aucun ordre, ne permet pas de parier et n'est pas affilié à Polymarket. Les données proviennent des API publiques de Polymarket et restent soumises à ses conditions d'utilisation.",
    ),
  );
}

function pageHeader(title, lede, eyebrow = null) {
  return h(
    'header',
    { class: 'hero' },
    eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null,
    h('h1', null, title),
    lede ? h('p', { class: 'lede' }, lede) : null,
  );
}

/* ------------------------------------------------------------------ */
/* Graphiques SVG                                                      */
/* ------------------------------------------------------------------ */

function probabilityChart(market, predictions, resolution) {
  const W = 720;
  const H = 300;
  const padL = 46;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const hist = (market.history?.points || []).filter((p) => isNum(p.t) && isNum(p.p));
  const times = [];
  if (hist.length) times.push(hist[0].t * 1000, hist[hist.length - 1].t * 1000);
  for (const p of predictions) {
    const t = Date.parse(p.createdAt);
    if (Number.isFinite(t)) times.push(t);
  }
  if (resolution?.observedAt && Number.isFinite(Date.parse(resolution.observedAt))) {
    times.push(Date.parse(resolution.observedAt));
  }
  let minT;
  let maxT;
  if (times.length) {
    minT = Math.min(...times);
    maxT = Math.max(...times);
  } else {
    maxT = Date.now();
    minT = maxT - 7 * 86_400_000;
  }
  if (maxT - minT < 3_600_000) {
    const mid = (minT + maxT) / 2;
    minT = mid - 1_800_000;
    maxT = mid + 1_800_000;
  }

  const x = (ms) => padL + ((ms - minT) / (maxT - minT)) * innerW;
  const y = (p) => padT + (1 - Math.max(0, Math.min(1, p))) * innerH;

  const svg = s('svg', {
    class: 'chart',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': 'Évolution de la probabilité du marché et estimations IA dans le temps',
  });

  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    const yy = y(tick);
    svg.appendChild(s('line', { class: 'chart-grid', x1: padL, x2: W - padR, y1: yy, y2: yy }));
    svg.appendChild(s('text', { class: 'chart-label', x: padL - 8, y: yy + 4, 'text-anchor': 'end' }, `${Math.round(tick * 100)} %`));
  }

  const fmtDay = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
  for (const [frac, anchor] of [[0, 'start'], [0.5, 'middle'], [1, 'end']]) {
    const t = minT + frac * (maxT - minT);
    svg.appendChild(
      s('text', { class: 'chart-label', x: padL + frac * innerW, y: H - 10, 'text-anchor': anchor }, fmtDay.format(new Date(t))),
    );
  }

  if (hist.length >= 2) {
    const line = hist
      .map((p) => `${x(p.t * 1000).toFixed(1)},${y(p.p).toFixed(1)}`)
      .join(' ');
    const area = `${padL},${y(0)} ${line} ${(padL + innerW).toFixed(1)},${y(0)}`;
    svg.appendChild(s('polygon', { class: 'chart-area', points: area }));
    svg.appendChild(s('polyline', { class: 'chart-line-market', points: line, fill: 'none' }));
  }

  const sortedPredictions = [...predictions].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const p of sortedPredictions) {
    const t = Date.parse(p.createdAt);
    if (!Number.isFinite(t)) continue;
    svg.appendChild(
      s(
        'circle',
        { class: 'chart-dot-ai', cx: x(t).toFixed(1), cy: y(p.aiProbability).toFixed(1), r: 5.5 },
        s('title', {}, `IA · ${dateLong(p.createdAt)} · ${pct(p.aiProbability)} (marché ${pct(p.marketProbability)}, ${confidenceText(p.confidence, p.confidenceReported)})`),
      ),
    );
  }

  if (resolution && hist.length) {
    const lastT = hist[hist.length - 1].t * 1000;
    svg.appendChild(
      s(
        'circle',
        { class: 'chart-dot-outcome', cx: x(lastT).toFixed(1), cy: y(resolution.outcome === 1 ? 1 : 0).toFixed(1), r: 5 },
        s('title', {}, `Résolu ${resolvedWord(market, resolution.outcome)}`),
      ),
    );
  }

  return svg;
}

function calibrationChart(bins) {
  const W = 460;
  const H = 360;
  const padL = 52;
  const padR = 18;
  const padT = 18;
  const padB = 52;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const x = (p) => padL + p * innerW;
  const y = (p) => padT + (1 - p) * innerH;

  const svg = s('svg', {
    class: 'chart',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': 'Courbe de calibration : probabilité annoncée par l’IA contre fréquence observée',
  });

  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    svg.appendChild(s('line', { class: 'chart-grid', x1: padL, x2: W - padR, y1: y(tick), y2: y(tick) }));
    svg.appendChild(s('line', { class: 'chart-grid', x1: x(tick), x2: x(tick), y1: padT, y2: H - padB }));
    svg.appendChild(s('text', { class: 'chart-label', x: padL - 8, y: y(tick) + 4, 'text-anchor': 'end' }, `${Math.round(tick * 100)} %`));
    svg.appendChild(s('text', { class: 'chart-label', x: x(tick), y: H - padB + 18, 'text-anchor': 'middle' }, `${Math.round(tick * 100)} %`));
  }

  svg.appendChild(
    s('line', { class: 'chart-grid', x1: x(0), y1: y(0), x2: x(1), y2: y(1), 'stroke-dasharray': '5 5' }),
  );
  svg.appendChild(s('text', { class: 'chart-label', x: padL + innerW / 2, y: H - 8, 'text-anchor': 'middle' }, 'Probabilité annoncée par l’IA'));
  svg.appendChild(
    s(
      'text',
      { class: 'chart-label', x: 14, y: padT + innerH / 2, 'text-anchor': 'middle', transform: `rotate(-90 14 ${padT + innerH / 2})` },
      'Fréquence observée',
    ),
  );

  for (const bin of bins || []) {
    if (!bin.n || !isNum(bin.meanPredicted) || !isNum(bin.observedRate)) continue;
    const r = 5 + Math.min(10, Math.sqrt(bin.n) * 2);
    const label = `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)} % · ${bin.n} résolue(s) · annoncé ${pct(bin.meanPredicted)} · observé ${pct(bin.observedRate)}`;
    svg.appendChild(
      s(
        'circle',
        { class: 'chart-dot-ai', cx: x(bin.meanPredicted).toFixed(1), cy: y(bin.observedRate).toFixed(1), r: r.toFixed(1) },
        s('title', {}, label),
      ),
    );
  }
  return svg;
}

function hBar(value, max, kind) {
  const W = 200;
  const H = 12;
  const ratio = Math.max(0.02, Math.min(1, (isNum(value) ? value : 0) / Math.max(max, 1e-9)));
  return s(
    'svg',
    { class: 'hbar', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    s('rect', { class: 'hbar-track', x: 0, y: 0, width: W, height: H, rx: 2 }),
    s('rect', { class: `hbar-fill-${kind}`, x: 0, y: 0, width: Math.max(ratio * W, 3), height: H, rx: 2 }),
  );
}

/* ------------------------------------------------------------------ */
/* Cartes de marché                                                    */
/* ------------------------------------------------------------------ */

function disagreementCard(market, index) {
  const p = market.prediction;
  const label = issueWord(market);
  const href = `/marche/${encodeURIComponent(market.slug || market.id)}`;
  return h(
    'li',
    { class: 'rank-card' },
    h('div', { class: 'rank-num', 'aria-hidden': 'true' }, String(index + 1)),
    h(
      'div',
      { class: 'rank-main' },
      h(
        'div',
        { class: 'card-meta' },
        pill(market.category?.label || 'Autre', 'pill pill-cat'),
        h('span', { class: 'meta-muted' }, `Issue « ${label} » · échéance ${daysUntil(market.endDate)}`),
      ),
      h('h3', { class: 'rank-q' }, h('a', { href }, market.question)),
      h(
        'div',
        { class: 'compare' },
        h('div', { class: 'compare-bars' }, dualBar(market.price, p.aiProbability)),
        h(
          'div',
          { class: 'compare-legend' },
          h('span', { class: 'legend-item' }, h('i', { class: 'swatch swatch-market' }), `Marché ${pct(market.price)}`),
          h('span', { class: 'legend-item' }, h('i', { class: 'swatch swatch-ai' }), `IA ${pct(p.aiProbability)}`),
        ),
      ),
      h('p', { class: 'rank-why' }, p.rationale),
      h(
        'div',
        { class: 'card-foot' },
        edgeBadge(p.edge),
        h('span', { class: 'edge-direction' }, edgeDirectionText(p.edge, label)),
        confidenceChip(p.confidence, p.confidenceReported),
        h('a', { class: 'card-link', href }, 'Voir l’analyse et les sources →'),
      ),
    ),
  );
}

function marketCard(market, llmConfigured) {
  const p = market.prediction;
  const href = `/marche/${encodeURIComponent(market.slug || market.id)}`;
  return h(
    'article',
    { class: 'market-card' },
    h(
      'div',
      { class: 'card-meta' },
      pill(market.category?.label || 'Autre', 'pill pill-cat'),
      h('span', { class: 'meta-muted' }, `Échéance ${daysUntil(market.endDate)}`),
    ),
    h('h3', { class: 'market-q' }, h('a', { href }, market.question)),
    h(
      'div',
      { class: 'market-compare' },
      h(
        'div',
        { class: 'compare-rows' },
        h('span', { class: 'compare-row' }, h('span', { class: 'row-label' }, 'Marché'), h('span', { class: 'row-val market-val' }, pct(market.price))),
        h(
          'span',
          { class: 'compare-row' },
          h('span', { class: 'row-label' }, 'IA'),
          h('span', { class: 'row-val ai-val' }, p ? pct(p.aiProbability) : '—'),
        ),
      ),
      dualBar(market.price, p ? p.aiProbability : null),
    ),
    p
      ? h('div', { class: 'card-foot' }, edgeBadge(p.edge), confidenceChip(p.confidence, p.confidenceReported))
      : h('div', { class: 'card-foot' }, h('span', { class: 'pending-pill' }, llmConfigured ? 'Estimation IA en attente' : 'IA non configurée')),
    h(
      'div',
      { class: 'card-foot card-foot-sub' },
      h('span', { class: 'meta-muted' }, `Vol. 24 h ${money(market.volume24h)}`),
      sparkline(market.history),
    ),
  );
}

function sortMarkets(markets, sort) {
  const list = [...markets];
  if (sort === 'volume') list.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0));
  else if (sort === 'end') list.sort((a, b) => (Date.parse(a.endDate) || Infinity) - (Date.parse(b.endDate) || Infinity));
  else if (sort === 'az') list.sort((a, b) => a.question.localeCompare(b.question, 'fr'));
  else {
    list.sort((a, b) => {
      const ea = a.prediction ? Math.abs(a.prediction.edge) : -1;
      const eb = b.prediction ? Math.abs(b.prediction.edge) : -1;
      if (eb !== ea) return eb - ea;
      return (b.volume24h ?? 0) - (a.volume24h ?? 0);
    });
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* Vue : accueil (classement des désaccords)                           */
/* ------------------------------------------------------------------ */

function heroBlock(status, data) {
  return h(
    'header',
    { class: 'hero' },
    h('p', { class: 'eyebrow' }, 'Polymarket en direct · estimations IA'),
    h('h1', null, "Là où l'IA n'est pas d'accord avec la foule"),
    h(
      'p',
      { class: 'lede' },
      "Pour chaque marché suivi, l'IA estime sa propre probabilité à partir d'actualités, sans voir le prix. Nous la comparons ensuite au prix Polymarket : l'écart est ce qui rend le classement intéressant.",
    ),
    h(
      'div',
      { class: 'status-row' },
      aiBadge(data.llm),
      h('span', { class: 'status-chip' }, `Mis à jour ${timeAgo(data.updatedAt || status.lastRefreshAt)}`),
      h('span', { class: 'status-chip' }, `${data.markets.length} marché${data.markets.length > 1 ? 's' : ''} suivi${data.markets.length > 1 ? 's' : ''}`),
      h('a', { class: 'status-chip', href: '/alertes' }, `${status.alertsCount || 0} alerte${(status.alertsCount || 0) > 1 ? 's' : ''}`),
      data.llm.configured ? h('span', { class: 'status-chip' }, `Cycle IA ${timeAgo(data.llm.lastRunAt) || 'pas encore lancé'}`) : null,
    ),
  );
}

function disagreementBlock(predicted, data, status) {
  const section = h(
    'section',
    { class: 'section' },
    h(
      'div',
      { class: 'section-head' },
      h(
        'div',
        null,
        h('h2', null, 'Classement des désaccords'),
        h('p', { class: 'section-sub' }, "Écart absolu entre la probabilité de l'IA et le prix du marché. Un écart positif signifie que l'IA juge l'issue plus probable que la foule."),
      ),
    ),
  );

  if (predicted.length === 0) {
    if (!data.llm.configured) {
      section.appendChild(
        emptyCard(
          'Aucune estimation IA pour le moment',
          "Le classement apparaîtra ici dès qu'un modèle de langage sera configuré et que le premier cycle IA aura tourné. Aucun chiffre n'est simulé sans modèle.",
        ),
      );
    } else {
      section.appendChild(
        emptyCard(
          'Les premières estimations IA arrivent',
          `Le cycle IA est actif (${data.llm.model}) mais aucun marché n'a encore été estimé. Le planificateur en traite quelques-uns à chaque passage.`,
        ),
      );
      if (status?.ai?.lastError) {
        section.appendChild(notice('error', 'Dernière erreur du cycle IA', status.ai.lastError));
      }
    }
    return section;
  }

  const list = h('ol', { class: 'rank-list' });
  predicted.slice(0, 8).forEach((market, index) => list.appendChild(disagreementCard(market, index)));
  section.appendChild(list);
  return section;
}

async function viewHome(token) {
  const [status, data] = await Promise.all([api('/api/status'), api('/api/markets')]);
  if (token !== renderSeq) return;
  document.title = "Polymarket Predict — L'IA face au marché";

  const frag = document.createDocumentFragment();
  frag.appendChild(heroBlock(status, data));
  if (!data.llm.configured) frag.appendChild(aiSetupNotice(status));
  else if (status.lastError) {
    frag.appendChild(
      notice('error', 'Dernier rafraîchissement en échec', `${status.lastError.message}${status.lastError.hint ? ` — ${status.lastError.hint}` : ''}`),
    );
  }

  if (!status.ready) {
    frag.appendChild(
      emptyCard(
        'Première synchronisation en cours…',
        'Les marchés Polymarket, leurs prix et leur historique arrivent dans quelques secondes. Cette page se met à jour automatiquement.',
      ),
    );
    appRoot.replaceChildren(frag);
    clearPoll();
    pollTimer = setTimeout(() => {
      if (token === renderSeq) viewHome(token).catch(() => {});
    }, 3500);
    return;
  }

  const predicted = data.markets
    .filter((m) => m.prediction)
    .sort((a, b) => Math.abs(b.prediction.edge) - Math.abs(a.prediction.edge));
  frag.appendChild(disagreementBlock(predicted, data, status));

  const preview = h(
    'section',
    { class: 'section' },
    h(
      'div',
      { class: 'section-head' },
      h(
        'div',
        null,
        h('h2', null, 'Marchés suivis'),
        h('p', { class: 'section-sub' }, 'Un aperçu des marchés les plus actifs suivis en continu. Recherche et filtres complets dans l’explorateur.'),
      ),
      h('a', { class: 'card-link', href: '/marches' }, 'Tous les marchés →'),
    ),
  );
  const grid = h('div', { class: 'market-grid' });
  for (const market of sortMarkets(data.markets, 'edge').slice(0, 6)) {
    grid.appendChild(marketCard(market, data.llm.configured));
  }
  preview.appendChild(grid);
  frag.appendChild(preview);
  frag.appendChild(disclaimerBlock());

  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* Vue : explorateur de marchés                                        */
/* ------------------------------------------------------------------ */

async function viewMarkets(token) {
  const [status, data] = await Promise.all([api('/api/status'), api('/api/markets')]);
  if (token !== renderSeq) return;
  document.title = 'Marchés suivis — Polymarket Predict';

  const params = new URLSearchParams(location.search);
  const filter = {
    category: params.get('categorie') || 'tous',
    q: params.get('q') || '',
    sort: params.get('tri') || 'edge',
  };

  const seen = new Set();
  const cats = [{ slug: 'tous', label: 'Tous', count: data.markets.length }];
  for (const c of data.categories || []) {
    if (seen.has(c.slug)) continue;
    if (c.count > 0 || c.slug === filter.category) {
      seen.add(c.slug);
      cats.push(c);
    }
  }

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Marchés suivis',
      'Filtrez par catégorie, recherchez un sujet et triez par écart IA, volume ou échéance. Les prix viennent du carnet CLOB et l’historique de la Data API de Polymarket.',
      'Explorateur',
    ),
  );
  if (!data.llm.configured) frag.appendChild(aiSetupNotice(status, { compact: true }));

  const listWrap = h('div', { class: 'market-grid' });
  const countEl = h('p', { class: 'result-count', 'aria-live': 'polite' });

  const chips = h('div', { class: 'filter-group', role: 'group', 'aria-label': 'Filtrer par catégorie' });
  const chipButtons = [];
  for (const c of cats) {
    const button = h(
      'button',
      {
        type: 'button',
        class: 'filter-chip',
        'aria-pressed': c.slug === filter.category ? 'true' : 'false',
        onClick: () => {
          filter.category = c.slug;
          for (const b of chipButtons) b.setAttribute('aria-pressed', b.dataset.slug === filter.category ? 'true' : 'false');
          paint();
        },
      },
      `${c.label} (${c.count})`,
    );
    button.dataset.slug = c.slug;
    chipButtons.push(button);
    chips.appendChild(button);
  }

  const searchInput = h('input', {
    type: 'search',
    class: 'search-input',
    placeholder: 'Rechercher un marché (ex. Bitcoin, Fed, élection…)',
    'aria-label': 'Rechercher un marché',
    autocomplete: 'off',
    value: filter.q,
    onInput: (event) => {
      filter.q = event.target.value;
      paint();
    },
  });

  const sortSelect = h(
    'select',
    {
      class: 'sort-select',
      'aria-label': 'Trier les marchés',
      onChange: (event) => {
        filter.sort = event.target.value;
        paint();
      },
    },
    ...[
      ['edge', 'Plus fort écart IA'],
      ['volume', 'Volume 24 h'],
      ['end', 'Échéance la plus proche'],
      ['az', 'Question (A → Z)'],
    ].map(([value, label]) => {
      const option = h('option', { value }, label);
      if (value === filter.sort) option.setAttribute('selected', '');
      return option;
    }),
  );

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h('div', { class: 'search-field' }, searchInput),
    sortSelect,
  );

  function paint() {
    const q = filter.q.trim().toLowerCase();
    let list = data.markets;
    if (filter.category !== 'tous') list = list.filter((m) => m.category?.slug === filter.category);
    if (q) {
      list = list.filter(
        (m) =>
          m.question.toLowerCase().includes(q) ||
          String(m.eventTitle || '').toLowerCase().includes(q) ||
          String(m.category?.label || '').toLowerCase().includes(q),
      );
    }
    const sorted = sortMarkets(list, filter.sort);
    listWrap.replaceChildren();
    if (sorted.length === 0) {
      listWrap.appendChild(emptyCard('Aucun marché ne correspond', 'Essayez une autre recherche ou une autre catégorie.'));
    } else {
      for (const market of sorted) listWrap.appendChild(marketCard(market, data.llm.configured));
    }
    countEl.textContent = `${sorted.length} marché${sorted.length > 1 ? 's' : ''} affiché${sorted.length > 1 ? 's' : ''} sur ${data.markets.length}`;

    const query = new URLSearchParams();
    if (filter.category !== 'tous') query.set('categorie', filter.category);
    if (filter.q.trim()) query.set('q', filter.q.trim());
    if (filter.sort !== 'edge') query.set('tri', filter.sort);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    history.replaceState({}, '', `/marches${suffix}`);
  }

  const explorer = h(
    'section',
    { class: 'section' },
    toolbar,
    chips,
    countEl,
    listWrap,
  );

  frag.appendChild(explorer);
  frag.appendChild(disclaimerBlock());
  appRoot.replaceChildren(frag);
  paint();
}

/* ------------------------------------------------------------------ */
/* Vue : détail d'un marché                                            */
/* ------------------------------------------------------------------ */

function bookPanel(market) {
  const book = market.book;
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, "Carnet d'ordres (CLOB)"), h('span', { class: 'panel-sub' }, book ? `Relevé ${timeAgo(book.updatedAt)}` : '')),
  );
  if (!book) {
    panel.appendChild(h('p', { class: 'book-empty' }, "Carnet d'ordres indisponible : le prix affiché provient de Gamma, moins frais que le CLOB."));
    return panel;
  }
  panel.appendChild(
    h(
      'div',
      { class: 'book-meta' },
      h('span', null, `Meilleur achat ${pct(market.bestBid)}`),
      h('span', null, `Meilleure vente ${pct(market.bestAsk)}`),
      h('span', null, `Écart ${isNum(market.spread) ? pts(market.spread) : '—'}`),
    ),
  );

  const side = (title, levels, kind) => {
    const wrap = h('div', { class: 'book-side' }, h('h4', null, title));
    if (!levels || levels.length === 0) {
      wrap.appendChild(h('p', { class: 'book-empty' }, 'Aucun ordre affiché.'));
      return wrap;
    }
    const table = h('table', { class: 'book-table' });
    const body = h('tbody');
    for (const level of levels.slice(0, 4)) {
      body.appendChild(
        h(
          'tr',
          { class: kind === 'bid' ? 'book-bid' : 'book-ask' },
          h('td', null, pct(level.price, 1)),
          h('td', null, `${fmtInt.format(level.size)} parts`),
        ),
      );
    }
    table.appendChild(body);
    wrap.appendChild(table);
    return wrap;
  };

  panel.appendChild(h('div', { class: 'book-grid' }, side('Achats', book.bids, 'bid'), side('Ventes', book.asks, 'ask')));
  return panel;
}

function rulesPanel(market) {
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Règles de résolution')),
  );
  const description = (market.description || '').trim();
  const snippet = market.rulesSnippet || '';
  if (snippet) panel.appendChild(h('p', { class: 'rules-snippet' }, snippet));
  else if (!description) panel.appendChild(h('p', { class: 'book-empty' }, 'Description non fournie par Polymarket.'));

  if (description && description.length > snippet.length + 20) {
    panel.appendChild(
      h(
        'details',
        null,
        h('summary', null, 'Lire la description complète'),
        h('p', { class: 'description' }, description),
      ),
    );
  } else if (description && !snippet) {
    panel.appendChild(h('p', { class: 'description' }, description));
  }

  const meta = h('dl', { class: 'meta-list' });
  const addMeta = (label, value) => {
    if (!value) return;
    meta.appendChild(h('dt', null, label));
    meta.appendChild(h('dd', null, value));
  };
  addMeta('Échéance', `${dateLong(market.endDate)} (${daysUntil(market.endDate)})`);
  if (market.resolutionSource) {
    const safeSource = safeHttpUrl(market.resolutionSource);
    addMeta(
      'Source de résolution',
      safeSource ? h('a', { href: safeSource, target: '_blank', rel: 'noopener noreferrer' }, market.resolutionSource) : market.resolutionSource,
    );
  }
  if (market.eventTitle) addMeta('Événement', market.eventTitle);
  const polyUrl = safePolymarketUrl(market.url);
  if (polyUrl) {
    addMeta(
      'Sur Polymarket',
      h('a', { href: polyUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Voir le marché sur polymarket.com ↗'),
    );
  }
  if (meta.childElementCount) panel.appendChild(meta);
  return panel;
}

function whyPanel(prediction) {
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, "Pourquoi l'IA pense ça"), prediction ? h('span', { class: 'panel-sub' }, `Estimée ${dateLong(prediction.createdAt)}`) : null),
  );
  if (!prediction) {
    panel.appendChild(h('p', { class: 'book-empty' }, "Aucune estimation IA n'a encore été produite pour ce marché."));
    return panel;
  }

  panel.appendChild(h('p', { class: 'why-text' }, prediction.rationale));

  if (prediction.factors && prediction.factors.length) {
    panel.appendChild(h('h3', { class: 'subhead' }, 'Facteurs clés'));
    const list = h('ul', { class: 'factor-list' });
    for (const factor of prediction.factors) list.appendChild(h('li', null, factor));
    panel.appendChild(list);
  }

  panel.appendChild(h('h3', { class: 'subhead' }, 'Sources utilisées'));
  if (prediction.sources && prediction.sources.length) {
    const list = h('ol', { class: 'source-list' });
    for (const source of prediction.sources) {
      const url = safeHttpUrl(source.url);
      const metaParts = [source.source, source.publishedAt ? dateShort(source.publishedAt) : null].filter(Boolean);
      list.appendChild(
        h(
          'li',
          { class: 'source-item' },
          url
            ? h('a', { class: 'source-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, source.title)
            : h('span', null, source.title),
          metaParts.length ? h('span', { class: 'source-meta' }, metaParts.join(' · ')) : null,
        ),
      );
    }
    panel.appendChild(list);
  } else {
    panel.appendChild(h('p', { class: 'book-empty' }, "L'IA n'a cité aucune source précise pour cette estimation."));
  }

  const research = prediction.research;
  if (research) {
    const researchText = research.ok === false
      ? `Recherche web en échec (${research.providerLabel || research.provider}) : ${research.error || 'indisponible'}.`
      : `Recherche web : ${research.count} article${research.count > 1 ? 's' : ''} consulté${research.count > 1 ? 's' : ''} via ${research.providerLabel || research.provider} — requête « ${research.query} ».`;
    panel.appendChild(h('p', { class: 'small-note' }, researchText));
  }
  panel.appendChild(
    h(
      'p',
      { class: 'small-note' },
      `Modèle : ${prediction.model || 'inconnu'} · estimation figée dans le registre le ${dateLong(prediction.createdAt)}. L'IA ne voit pas le prix du marché au moment d'estimer.`,
    ),
  );
  return panel;
}

function marketPredictionsTable(predictions, market) {
  const panel = h(
    'section',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Historique des estimations IA pour ce marché'),
      h('span', { class: 'panel-sub' }, `${predictions.length} estimation${predictions.length > 1 ? 's' : ''} enregistrée${predictions.length > 1 ? 's' : ''}`),
    ),
  );
  if (!predictions.length) {
    panel.appendChild(h('p', { class: 'book-empty' }, "Aucune estimation enregistrée pour ce marché."));
    return panel;
  }
  const table = h('table', { class: 'data-table' });
  table.appendChild(
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', null, 'Date'),
        h('th', { class: 'num' }, 'IA'),
        h('th', { class: 'num' }, 'Marché'),
        h('th', { class: 'num' }, 'Écart'),
        h('th', { class: 'num' }, 'Confiance'),
        h('th', null, 'Statut'),
      ),
    ),
  );
  const body = h('tbody');
  for (const p of predictions) {
    let statusCell;
    if (p.status === 'resolved') {
      statusCell = h(
        'span',
        { class: 'status-resolved' },
        `Résolu ${resolvedWord(market, p.outcome)}`,
        h('span', { class: 'brier-line' }, `Brier IA ${brier(p.aiBrier)} · marché ${brier(p.marketBrier)}`),
      );
    } else if (p.status === 'invalid') {
      statusCell = h('span', { class: 'status-invalid' }, 'Exclue (datée après échéance)');
    } else {
      statusCell = h('span', { class: 'status-pending' }, 'En attente de résolution');
    }
    body.appendChild(
      h(
        'tr',
        null,
        h('td', null, dateLong(p.createdAt)),
        h('td', { class: 'num ai-val' }, pct(p.aiProbability)),
        h('td', { class: 'num market-val' }, pct(p.marketProbability)),
        h('td', { class: 'num' }, pts(p.edge)),
        h('td', { class: 'num' }, p.confidenceReported === false ? 'n.d.' : `${Math.round(p.confidence * 100)}/100`),
        h('td', null, statusCell),
      ),
    );
  }
  table.appendChild(body);
  panel.appendChild(h('div', { class: 'table-wrap' }, table));
  panel.appendChild(
    h(
      'p',
      { class: 'small-note' },
      'Chaque ligne est inscrite dans un registre public chaîné par empreintes avant la résolution : elle ne peut plus être modifiée ni supprimée. ',
      h('a', { href: '/historique' }, 'Voir le suivi de performance →'),
    ),
  );
  return panel;
}

async function viewMarket(token, slug) {
  const data = await api(`/api/markets/${encodeURIComponent(slug)}`);
  if (token !== renderSeq) return;
  const market = data.market;
  const predictions = data.predictions || [];
  const latest = predictions[0] || null;
  const resolution = data.resolution || null;
  const label = issueWord(market);
  document.title = `${market.question} — Polymarket Predict`;

  const frag = document.createDocumentFragment();
  frag.appendChild(h('a', { class: 'back-link', href: '/marches' }, '← Tous les marchés'));

  /* En-tête */
  const head = h(
    'header',
    { class: 'market-head' },
    h(
      'div',
      { class: 'card-meta' },
      pill(market.category?.label || 'Autre', 'pill pill-cat'),
      resolution
        ? pill(`Résolu ${resolvedWord(market, resolution.outcome)}`, 'pill pill-resolved')
        : Date.parse(market.endDate) < Date.now()
          ? pill('Résolution en attente', 'pill pill-warn')
          : pill('Ouvert', 'pill pill-open'),
      h('span', { class: 'meta-muted' }, `Issue suivie : « ${label} »`),
    ),
    h('h1', { class: 'market-title' }, market.question),
    h(
      'div',
      { class: 'market-meta' },
      market.eventTitle ? h('span', null, market.eventTitle) : null,
      h('span', null, `Échéance : ${dateLong(market.endDate)} (${daysUntil(market.endDate)})`),
      safePolymarketUrl(market.url)
        ? h('a', { href: safePolymarketUrl(market.url), target: '_blank', rel: 'noopener noreferrer' }, 'Ouvrir sur Polymarket ↗')
        : null,
    ),
  );
  if (data.fromLedgerOnly) {
    head.appendChild(
      notice('info', 'Marché clôturé', "Ce marché n'est plus dans le catalogue suivi : les données affichées proviennent de l'instantané figé dans le registre au moment des estimations."),
    );
  }
  frag.appendChild(head);

  /* Verdict : marché vs IA */
  const sourceLabels = {
    'clob-book': 'Prix CLOB (carnet)',
    'clob-midpoint': 'Prix CLOB (midpoint)',
    gamma: 'Prix Gamma (repli)',
    snapshot: 'Instantané du registre',
  };
  const verdict = h('section', { class: 'panel verdict', 'aria-label': 'Comparaison marché et IA' });
  if (resolution) {
    verdict.appendChild(
      h(
        'div',
        { class: 'verdict-resolved' },
        `Marché résolu : ${resolvedWord(market, resolution.outcome)} — constaté le ${dateLong(resolution.observedAt)} (source : Gamma).`,
      ),
    );
  }
  const grid = h('div', { class: 'verdict-grid' });

  grid.appendChild(
    h(
      'div',
      { class: 'verdict-col col-market' },
      h('span', { class: 'verdict-label' }, 'Prix du marché'),
      h('span', { class: 'verdict-value verdict-market-value' }, pct(market.price)),
      h('span', { class: 'verdict-sub' }, `Probabilité implicite de « ${label} »`),
      h(
        'span',
        { class: 'verdict-sub' },
        `${sourceLabels[market.priceSource] || market.priceSource} · achat ${pct(market.bestBid)} / vente ${pct(market.bestAsk)}`,
      ),
    ),
  );

  const aiCol = h(
    'div',
    { class: 'verdict-col col-ai' },
    h('span', { class: 'verdict-label' }, 'Estimation IA'),
    h('span', { class: 'verdict-value verdict-ai-value' }, latest ? pct(latest.aiProbability) : '—'),
  );
  if (latest) {
    aiCol.appendChild(
      h(
        'div',
        { class: 'verdict-meta-row' },
        confidenceChip(latest.confidence, latest.confidenceReported),
      ),
    );
    aiCol.appendChild(h('span', { class: 'verdict-sub' }, `Estimée le ${dateLong(latest.createdAt)} · ${latest.model || 'modèle inconnu'}`));
  } else {
    aiCol.appendChild(
      h(
        'span',
        { class: 'verdict-sub' },
        data.llm.configured
          ? 'Aucune estimation pour ce marché : il attend son tour dans le prochain cycle IA.'
          : 'IA non configurée : aucune estimation produite (voir la méthode pour l’activer).',
      ),
    );
  }
  grid.appendChild(aiCol);

  const edgeCol = h(
    'div',
    { class: 'verdict-col col-edge' },
    h('span', { class: 'verdict-label' }, 'Écart IA − marché'),
  );
  if (latest) {
    edgeCol.appendChild(h('div', { class: 'verdict-meta-row' }, edgeBadge(latest.edge, 'edge-big')));
    edgeCol.appendChild(h('span', { class: 'edge-direction' }, edgeDirectionText(latest.edge, label)));
    edgeCol.appendChild(h('span', { class: 'verdict-sub' }, 'Écart en points de probabilité, calculé au moment de l’estimation.'));
  } else {
    edgeCol.appendChild(h('span', { class: 'verdict-value' }, '—'));
    edgeCol.appendChild(h('span', { class: 'verdict-sub' }, 'Disponible dès la première estimation IA.'));
  }
  grid.appendChild(edgeCol);
  verdict.appendChild(grid);
  frag.appendChild(verdict);

  /* Graphique */
  const chartPanel = h(
    'section',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Évolution de la probabilité'),
      h('span', { class: 'panel-sub' }, 'Prix du marché sur 7 jours et estimations IA dans le temps'),
    ),
  );
  const hist = market.history;
  if ((hist?.points?.length || 0) >= 2 || predictions.length) {
    chartPanel.appendChild(h('div', { class: 'chart-wrap' }, probabilityChart(market, predictions, resolution)));
    chartPanel.appendChild(
      h(
        'div',
        { class: 'chart-legend' },
        h('span', null, h('i', { class: 'legend-line' }), 'Prix du marché'),
        h('span', null, h('i', { class: 'legend-dot' }), `Estimations IA (${predictions.length})`),
        resolution ? h('span', null, h('i', { class: 'legend-dot legend-dot-outcome', 'aria-hidden': 'true' }), `Résolution : ${resolvedWord(market, resolution.outcome)}`) : null,
      ),
    );
    if (hist?.points?.length >= 2) {
      chartPanel.appendChild(
        h(
          'p',
          { class: 'chart-meta' },
          `Historique Data API : du ${dateShort(hist.from)} au ${dateShort(hist.to)} · minimum ${pct(hist.min?.p)} · maximum ${pct(hist.max?.p)}.`,
        ),
      );
    }
  } else {
    chartPanel.appendChild(h('p', { class: 'chart-empty' }, 'Historique de prix indisponible pour ce marché.'));
  }
  frag.appendChild(chartPanel);

  /* Pourquoi + carnet/règles */
  const detail = h(
    'div',
    { class: 'detail-grid' },
    h('div', { class: 'stack' }, whyPanel(latest), marketPredictionsTable(predictions, market)),
    h('div', { class: 'stack' }, bookPanel(market), rulesPanel(market)),
  );
  frag.appendChild(detail);
  frag.appendChild(disclaimerBlock());

  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* Vue : historique public et performance                              */
/* ------------------------------------------------------------------ */

function metricCard(label, value, sub, cls = '') {
  return h(
    'div',
    { class: 'metric-card' },
    h('span', { class: 'metric-label' }, label),
    h('span', { class: `metric-value ${cls}`.trim() }, value),
    sub ? h('span', { class: 'metric-sub' }, sub) : null,
  );
}

async function viewHistory(token) {
  const data = await api('/api/history');
  if (token !== renderSeq) return;
  document.title = 'Historique & performance — Polymarket Predict';

  const stats = data.stats;
  const integrity = data.integrity;
  const frag = document.createDocumentFragment();

  frag.appendChild(
    pageHeader(
      'Historique public & performance',
      "Chaque estimation IA est enregistrée avec sa date, avant la résolution du marché, dans un registre append-only chaîné par empreintes. Les scores ci-dessous sont calculés à partir de ce registre, sans retouche possible.",
      'Preuve publique',
    ),
  );

  if (integrity.valid) {
    frag.appendChild(
      h(
        'div',
        { class: 'integrity ok', role: 'status' },
        h('strong', null, 'Registre intègre'),
        h(
          'span',
          null,
          `Chaîne SHA-256 vérifiée sur ${integrity.verifiedEntries} entrée${integrity.verifiedEntries > 1 ? 's' : ''} · ${integrity.predictions} prédiction${integrity.predictions > 1 ? 's' : ''} · ${integrity.resolutions} résolution${integrity.resolutions > 1 ? 's' : ''}.`,
        ),
        h('a', { href: '/methodologie' }, 'Comment ça marche'),
      ),
    );
  } else {
    frag.appendChild(
      h(
        'div',
        { class: 'integrity bad', role: 'alert' },
        h('strong', null, 'Registre altéré'),
        h(
          'span',
          null,
          `Chaîne rompue à la ligne ${(integrity.brokenAt ?? 0) + 1} (${integrity.reason || 'empreinte non conforme'}). Seules les ${integrity.verifiedEntries} entrées antérieures sont prises en compte dans les scores.`,
        ),
      ),
    );
  }

  const delta = stats.brierDelta;
  const deltaClass = !isNum(delta) ? '' : delta < -1e-9 ? 'good' : delta > 1e-9 ? 'bad' : '';
  const deltaSub = !isNum(delta)
    ? 'En attente de marchés résolus'
    : delta < -1e-9
      ? "L'IA fait mieux que le marché"
      : delta > 1e-9
        ? 'Le marché fait mieux que l’IA'
        : 'Égalité';

  frag.appendChild(
    h(
      'div',
      { class: 'metrics-grid' },
      metricCard(
        'Prédictions',
        String(stats.total),
        `${stats.resolved} résolue${stats.resolved > 1 ? 's' : ''} · ${stats.pending} en attente${stats.invalid ? ` · ${stats.invalid} exclue${stats.invalid > 1 ? 's' : ''}` : ''}`,
      ),
      metricCard('Brier IA', brier(stats.aiBrier), 'Plus bas = meilleur (0,25 = hasard)', 'ai'),
      metricCard('Brier marché', brier(stats.marketBrier), 'Prix Polymarket au moment de la prédiction', 'market'),
      metricCard('IA − marché', signedBrier(delta), deltaSub, deltaClass),
      metricCard('Calibration (ECE)', brier(stats.ece), 'Écart moyen entre annoncé et observé'),
    ),
  );

  if (stats.resolved === 0) {
    frag.appendChild(
      emptyCard(
        stats.total === 0
          ? 'Aucune prédiction enregistrée pour l’instant'
          : 'Les scores apparaîtront après les premières résolutions',
        data.llm.configured
          ? "Aucun marché prédit n'est encore résolu. Le Brier score et la courbe de calibration se rempliront automatiquement dès que les résolutions seront constatées via Gamma. Aucune performance n'est simulée ni extrapolée."
          : "Aucun modèle IA n'est configuré, donc aucune prédiction n'est produite ni enregistrée. Le registre reste vide et honnête jusqu'à l'activation d'un modèle.",
      ),
    );
  } else {
    /* Calibration */
    const calibrationPanel = h(
      'section',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Courbe de calibration'),
        h('span', { class: 'panel-sub' }, 'Probabilité annoncée par l’IA vs fréquence réelle des marchés résolus'),
      ),
    );
    const layout = h(
      'div',
      { class: 'calibration-layout' },
      h('div', { class: 'chart-wrap' }, calibrationChart(stats.calibration)),
    );
    const table = h('table', { class: 'calibration-table' });
    table.appendChild(
      h('thead', null, h('tr', null, h('th', null, 'Tranche'), h('th', null, 'n'), h('th', null, 'Annoncé'), h('th', null, 'Observé'))),
    );
    const tbody = h('tbody');
    for (const bin of stats.calibration || []) {
      if (!bin.n) continue;
      tbody.appendChild(
        h(
          'tr',
          null,
          h('td', null, `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)} %`),
          h('td', null, String(bin.n)),
          h('td', null, pct(bin.meanPredicted)),
          h('td', null, pct(bin.observedRate)),
        ),
      );
    }
    table.appendChild(tbody);
    layout.appendChild(
      h(
        'div',
        null,
        table,
        h('p', { class: 'small-note' }, 'Un point sur la diagonale signifie que lorsque l’IA annonce 60 %, l’événement se produit environ 60 % du temps.'),
      ),
    );
    calibrationPanel.appendChild(layout);
    frag.appendChild(calibrationPanel);

    /* IA vs marché */
    const maxBrier = Math.max(stats.aiBrier || 0, stats.marketBrier || 0, 0.05);
    const vs = h(
      'section',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'IA vs marché'),
        h('span', { class: 'panel-sub' }, 'Brier score sur les marchés résolus — barre plus courte = meilleur'),
      ),
    );
    vs.appendChild(
      h(
        'div',
        { class: 'vs-block' },
        h(
          'div',
          { class: 'vs-row' },
          h('span', { class: 'vs-label' }, 'IA'),
          hBar(stats.aiBrier, maxBrier, 'ai'),
          h('span', { class: 'vs-value ai-val' }, brier(stats.aiBrier)),
        ),
        h(
          'div',
          { class: 'vs-row' },
          h('span', { class: 'vs-label' }, 'Marché'),
          hBar(stats.marketBrier, maxBrier, 'market'),
          h('span', { class: 'vs-value market-val' }, brier(stats.marketBrier)),
        ),
      ),
    );
    vs.appendChild(
      h(
        'p',
        { class: 'small-note' },
        `Sur ${stats.resolved} marché${stats.resolved > 1 ? 's' : ''} résolu${stats.resolved > 1 ? 's' : ''} : l'IA obtient un meilleur Brier que le marché ${stats.aiWins} fois, le marché ${stats.marketWins} fois, ${stats.ties} égalité${stats.ties > 1 ? 's' : ''}.`,
      ),
    );
    frag.appendChild(vs);
  }

  /* Journal des prédictions */
  const journal = h(
    'section',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Journal des prédictions'),
      h(
        'span',
        { class: 'panel-sub' },
        `${data.journalTotal ?? data.predictions.length} entrée${(data.journalTotal ?? data.predictions.length) > 1 ? 's' : ''} au registre` +
          (data.journalTotal > data.predictions.length ? ` · les ${data.predictions.length} plus récentes affichées` : '') +
          ' · de la plus récente à la plus ancienne',
      ),
    ),
  );
  if (data.predictions.length === 0) {
    journal.appendChild(h('p', { class: 'book-empty' }, 'Aucune prédiction enregistrée pour le moment.'));
  } else {
    const table = h('table', { class: 'data-table' });
    table.appendChild(
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, 'Date'),
          h('th', null, 'Marché'),
          h('th', { class: 'num' }, 'IA'),
          h('th', { class: 'num' }, 'Marché'),
          h('th', { class: 'num' }, 'Écart'),
          h('th', { class: 'num' }, 'Conf.'),
          h('th', null, 'Statut'),
        ),
      ),
    );
    const tbody = h('tbody');
    for (const p of data.predictions) {
      const href = `/marche/${encodeURIComponent(p.marketSlug || p.marketId)}`;
      let statusCell;
      if (p.status === 'resolved') {
        statusCell = h(
          'span',
          { class: 'status-resolved' },
          `Résolu ${p.isYesNo === false ? (p.outcome === 1 ? p.outcomeLabel : p.otherOutcomeLabel || 'autre issue') : p.outcome === 1 ? 'OUI' : 'NON'}`,
          h('span', { class: 'brier-line' }, `Brier IA ${brier(p.aiBrier)} · marché ${brier(p.marketBrier)}`),
        );
      } else if (p.status === 'invalid') {
        statusCell = h('span', { class: 'status-invalid' }, 'Exclue (datée après échéance)');
      } else {
        statusCell = h('span', { class: 'status-pending' }, 'En attente');
      }
      tbody.appendChild(
        h(
          'tr',
          null,
          h('td', null, dateLong(p.createdAt)),
          h('td', { class: 'q-cell' }, h('a', { href }, p.question)),
          h('td', { class: 'num ai-val' }, pct(p.aiProbability)),
          h('td', { class: 'num market-val' }, pct(p.marketProbability)),
          h('td', { class: 'num' }, pts(p.edge)),
          h('td', { class: 'num' }, p.confidenceReported === false ? 'n.d.' : `${Math.round(p.confidence * 100)}`),
          h('td', null, statusCell),
        ),
      );
    }
    table.appendChild(tbody);
    journal.appendChild(h('div', { class: 'table-wrap' }, table));
  }
  journal.appendChild(
    h(
      'p',
      { class: 'small-note' },
      "Une prédiction datée après l’échéance du marché est automatiquement exclue des scores. Les résolutions proviennent uniquement de la clôture officielle des marchés sur Gamma.",
    ),
  );
  frag.appendChild(journal);
  frag.appendChild(disclaimerBlock());

  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* Vue : alertes                                                       */
/* ------------------------------------------------------------------ */

async function viewAlerts(token) {
  const data = await api('/api/alerts');
  if (token !== renderSeq) return;
  document.title = 'Alertes — Polymarket Predict';

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Alertes',
      "Mouvements de prix soudains et écarts importants entre l'estimation IA et le marché. Les seuils sont configurables côté serveur.",
      'Signal',
    ),
  );

  const thresholds = data.thresholds || {};
  frag.appendChild(
    h(
      'p',
      { class: 'section-sub' },
      `Seuils actuels : mouvement ≥ ${absPts(thresholds.movePoints)} · écart IA/marché ≥ ${absPts(thresholds.edgePoints)} avec confiance ≥ ${Math.round((thresholds.minConfidence ?? 0) * 100)}/100 · anti-doublon ${thresholds.cooldownHours ?? 6} h.`,
    ),
  );

  if (!data.alerts.length) {
    frag.appendChild(
      emptyCard(
        'Aucune alerte pour le moment',
        "Les alertes sont créées à chaque cycle de rafraîchissement, quand un marché bouge fortement ou que l'écart IA/marché dépasse le seuil.",
      ),
    );
  } else {
    const list = h('div', { class: 'alert-list' });
    for (const alert of data.alerts) {
      const href = `/marche/${encodeURIComponent(alert.marketSlug || alert.marketId)}`;
      const typeLabel = alert.type === 'move' ? 'Mouvement fort' : 'Désaccord IA / marché';
      const isEdge = alert.type === 'edge';
      list.appendChild(
        h(
          'article',
          { class: `alert-card alert-${isEdge ? 'edge' : 'move'}` },
          h(
            'div',
            { class: 'alert-head' },
            h('span', { class: `alert-type alert-type-${isEdge ? 'edge' : 'move'}` }, typeLabel),
            h('span', { class: 'meta-muted', title: dateLong(alert.createdAt) }, timeAgo(alert.createdAt)),
          ),
          h('h3', { class: 'alert-q' }, h('a', { href }, alert.question)),
          h('p', { class: 'alert-text' }, alert.text),
          h(
            'div',
            { class: 'alert-foot' },
            isEdge && isNum(alert.confidence) ? h('span', null, `Confiance ${Math.round(alert.confidence * 100)}/100`) : null,
            h('span', null, dateLong(alert.createdAt)),
            h('a', { href }, 'Voir le marché →'),
          ),
        ),
      );
    }
    frag.appendChild(list);
  }
  frag.appendChild(disclaimerBlock());
  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* Vue : méthode                                                       */
/* ------------------------------------------------------------------ */

function methodSection(title, ...content) {
  return h('section', { class: 'panel method' }, h('h2', null, title), ...content);
}

async function viewMethod(token) {
  let status = null;
  try {
    status = await api('/api/status');
  } catch {
    status = null;
  }
  if (token !== renderSeq) return;
  document.title = 'Méthodologie — Polymarket Predict';
  const settings = status?.settings || {};
  const llm = status?.llm || { configured: false };

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Méthodologie, preuve et avertissements',
      "Comment l'IA forme ses estimations, comment le registre public empêche toute retouche, et ce que ce site ne fait pas.",
      'Transparence',
    ),
  );

  frag.appendChild(
    methodSection(
      '1. Trouver de la valeur, pas répéter les cotes',
      h(
        'p',
        null,
        "Pour chaque marché suivi, l'IA reçoit la question, les règles de résolution, l'échéance et une liste d'articles d'actualité récents. Elle ne voit jamais le prix Polymarket au moment d'estimer : elle produit sa propre probabilité, un score de confiance, les sources qu'elle a utilisées et une explication courte en français.",
      ),
      h('p', null, 'L’écart (edge) est ensuite calculé : ', h('span', { class: 'formula' }, 'écart = probabilité IA − prix du marché'), '. Un écart positif signifie que l’IA juge l’issue plus probable que la foule.'),
    ),
  );

  frag.appendChild(
    methodSection(
      '2. Les données et le rythme de mise à jour',
      h(
        'ul',
        null,
        h('li', null, h('strong', null, 'Gamma API'), ' — catalogue des marchés, catégories (tags), règles de résolution, clôture et issue finale.'),
        h('li', null, h('strong', null, 'CLOB API'), ' — carnet d’ordres et prix temps réel (meilleur achat/vente, midpoint).'),
        h('li', null, h('strong', null, 'Data API'), ' — historique de prix sur 7 jours pour les graphiques. L’ancien point d’historique du CLOB est retiré (HTTP 410), nous utilisons donc son remplaçant officiel.'),
        h('li', null, 'Recherche web : Google Actualités RSS par défaut (public, sans clé) ; Brave Search ou Webz.io si une clé est fournie.'),
      ),
      h(
        'p',
        null,
        `Les pages ne déclenchent jamais d'appel IA : elles lisent un cache. Un cycle de rafraîchissement tourne toutes les ${settings.refreshMinutes ?? 10} min (prix, historiques, résolutions, alertes) et le cycle IA toutes les ${settings.aiRefreshMinutes ?? 120} min, avec un budget de ${settings.aiMaxPerCycle ?? 4} marchés par passage et ${settings.marketsLimit ?? 24} marchés suivis au maximum. Un marché n'est réestimé qu'après ${settings.aiMinIntervalMinutes ?? 90} min, sauf si son prix a bougé de plus de ${Math.round((settings.aiReestimateMovePoints ?? 0.07) * 100)} pts.`,
      ),
      h(
        'p',
        null,
        "Pour un cron externe : ",
        h('code', null, 'npm run refresh'),
        ' produit le même cycle (désactivez le planificateur interne avec ',
        h('code', null, 'SCHEDULER=off'),
        ').',
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '3. Prouver que ça marche — sans triche possible',
      h(
        'p',
        null,
        'Chaque prédiction est ajoutée à la fin de ',
        h('code', null, 'data/ledger.jsonl'),
        ', un registre append-only où chaque ligne contient l’empreinte SHA-256 de la ligne précédente et de son contenu. Toute modification d’une ligne passée rompt la chaîne : la page Historique le signale et exclut les entrées non vérifiées des scores. Aucune route de l’API ne permet de modifier ou supprimer une entrée.',
      ),
      h(
        'ul',
        null,
        h('li', null, 'Horodatage : chaque prédiction porte la date serveur de son enregistrement. Une prédiction datée après l’échéance du marché est automatiquement exclue des scores.'),
        h('li', null, 'Résolution : ajoutée plus tard comme événement distinct, uniquement quand Gamma indique le marché clôturé avec une issue finale à 0/1.'),
        h('li', null, h('strong', null, 'Brier score'), ' : ', h('span', { class: 'formula' }, 'moyenne de (probabilité − issue)²'), '. 0 = parfait, 0,25 = hasard pour un binaire, plus bas = meilleur. Le même calcul est appliqué au prix du marché enregistré au moment de la prédiction.'),
        h('li', null, h('strong', null, 'Calibration'), ' : par tranche de 10 %, probabilité moyenne annoncée par l’IA contre fréquence réelle des marchés résolus ; l’ECE résume l’écart moyen pondéré.'),
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '4. Activer ou changer de modèle IA',
      h(
        'p',
        null,
        'Le pipeline fonctionne avec toute API compatible OpenAI (OpenAI, OpenRouter, Groq, Mistral, Baseten, DeepSeek, Ollama ou LM Studio en local). Copiez ',
        h('code', null, '.env.example'),
        ' vers ',
        h('code', null, '.env'),
        ' (fichier ignoré par Git, jamais exposé par l’API) et renseignez :',
      ),
      h('pre', { class: 'code-block' }, 'LLM_API_KEY=sk-...\nLLM_BASE_URL=https://api.openai.com/v1\nLLM_MODEL=gpt-4o-mini'),
      h(
        'p',
        null,
        'Modèle local sans clé : ',
        h('code', null, 'LLM_BASE_URL=http://127.0.0.1:11434/v1'),
        ' et ',
        h('code', null, 'LLM_MODEL=llama3.1'),
        ' (Ollama) ou le port de LM Studio. Relancez ensuite le serveur ou ',
        h('code', null, 'npm run refresh -- --ai'),
        '.',
      ),
      h(
        'p',
        null,
        "État actuel : ",
        h('strong', null, llm.configured ? `IA active (${llm.label})` : 'IA non configurée'),
        '. Sans modèle configuré, aucune estimation n’est produite ni inventée : le site l’indique clairement et continue d’afficher les données de marché en direct.',
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '5. Limites connues',
      h(
        'ul',
        null,
        h('li', null, "Un prix de marché n'est pas une vérité : c'est une probabilité implicite qui peut se tromper."),
        h('li', null, 'La couverture se limite aux marchés binaires les plus actifs de quelques catégories ; les marchés extrêmes (prix sous 3 % ou au-dessus de 97 %) sont écartés.'),
        h('li', null, "L'IA peut se tromper, mal lire une règle de résolution ou surpondérer une actualité. Les sources sont des titres et métadonnées d'articles, pas le texte intégral."),
        h('li', null, 'Les résolutions sont constatées au passage du cycle suivant ; un marché peut rester « en attente » quelques heures après sa clôture.'),
        h('li', null, 'Les API publiques de Polymarket peuvent évoluer sans préavis.'),
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '6. Avertissement et conditions d’utilisation des données',
      h(
        'p',
        null,
        h('strong', null, 'Ce site ne fournit pas de conseil financier.'),
        " Les probabilités et écarts sont publiés à titre informatif et de recherche. Aucun ordre n'est passé, aucun pari n'est possible ici, et ce site n'est ni affilié à Polymarket ni sponsorisé par Polymarket.",
      ),
      h(
        'p',
        null,
        'Les données de marchés proviennent des API publiques de Polymarket (Gamma, CLOB, Data) et restent la propriété de Polymarket. Leur utilisation, y compris une exposition publique ou une redistribution, est encadrée par les ',
        h('a', { href: 'https://polymarket.com/tos', target: '_blank', rel: 'noopener noreferrer' }, "conditions d'utilisation de Polymarket"),
        ' et la ',
        h('a', { href: 'https://docs.polymarket.com', target: '_blank', rel: 'noopener noreferrer' }, 'documentation développeur'),
        ". Vérifiez ces conditions — ainsi que la législation applicable dans votre juridiction — avant toute mise en ligne publique. Les accès en lecture aux données publiques ne nécessitent aucune clé API et nous n'accédons à aucune donnée privée.",
      ),
      h(
        'p',
        null,
        'Les liens vers les articles de presse pointent vers leurs éditeurs respectifs ; les titres et extraits appartiennent à leurs auteurs.',
      ),
    ),
  );

  frag.appendChild(disclaimerBlock());
  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* Routage                                                             */
/* ------------------------------------------------------------------ */

function viewNotFound() {
  document.title = 'Page inconnue — Polymarket Predict';
  appRoot.replaceChildren(
    emptyCard('Page inconnue', "L'adresse demandée n'existe pas.", h('p', null, h('a', { href: '/' }, '← Retour à l’accueil'))),
  );
}

async function renderRoute() {
  const token = ++renderSeq;
  clearPoll();
  const path = location.pathname;
  const isHome = path === '/';
  const isMarkets = path === '/marches';
  const marketMatch = path.match(/^\/marche\/([^/]+)\/?$/);
  const isHistory = path === '/historique';
  const isAlerts = path === '/alertes';
  const isMethod = path === '/methodologie';

  setActiveNav(isHome ? '/' : isMarkets ? '/marches' : isHistory ? '/historique' : isAlerts ? '/alertes' : isMethod ? '/methodologie' : marketMatch ? '/marches' : '');
  appRoot.replaceChildren(loadingBlock());

  try {
    if (isHome) await viewHome(token);
    else if (isMarkets) await viewMarkets(token);
    else if (marketMatch) await viewMarket(token, decodeURIComponent(marketMatch[1]));
    else if (isHistory) await viewHistory(token);
    else if (isAlerts) await viewAlerts(token);
    else if (isMethod) await viewMethod(token);
    else viewNotFound();
  } catch (err) {
    if (token !== renderSeq) return;
    appRoot.replaceChildren(errorPanel(err));
  }
}

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest?.('a');
  if (!anchor) return;
  if (anchor.target === '_blank' || anchor.hasAttribute('download')) return;
  const href = anchor.getAttribute('href') || '';
  if (!href.startsWith('/') || href.startsWith('//')) return;
  event.preventDefault();
  navigate(anchor.href ? new URL(anchor.href).pathname + new URL(anchor.href).search : href);
});

window.addEventListener('popstate', () => renderRoute());

renderRoute();
