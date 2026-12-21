/* “AI vs crowd” dashboard — zero dependencies, CSP self, mobile-first.
 * All data coming from the API is inserted via textContent / attributes
 * (never innerHTML), and no external resource is loaded. */

const appRoot = document.getElementById('app');
const SVG_NS = 'http://www.w3.org/2000/svg';
let renderSeq = 0;
let pollTimer = null;
let lastSeenStamp = null;
let aiJobRunning = false;
const POLL_INTERVAL_MS = 30_000;
const AI_POLL_INTERVAL_MS = 1_500;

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
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

const fmtInt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const fmt1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const fmt3 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function pct(value, digits = 0) {
  if (!isNum(value)) return '—';
  const points = value * 100;
  const n = digits === 0 ? fmtInt.format(points) : new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(points);
  return `${n}%`;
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
  if (rounded === 0) return '0.000';
  return `${rounded > 0 ? '+' : '−'}${fmt3.format(Math.abs(rounded))}`;
}

function money(value) {
  if (!isNum(value)) return '—';
  const fmt = (n, unit) => `${fmt1.format(n)} ${unit}`;
  if (value >= 1e9) return fmt(value / 1e9, 'B$');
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
  if (!d) return 'unknown date';
  return new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' }).format(d);
}

function dateLong(iso) {
  const d = parseDate(iso);
  if (!d) return 'unknown date';
  const day = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit' }).format(d);
  return `${day} at ${time}`;
}

function timeAgo(iso) {
  const d = parseDate(iso);
  if (!d) return '';
  const diff = Math.max(0, Date.now() - d.getTime());
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} d ago`;
}

function daysUntil(iso) {
  const d = parseDate(iso);
  if (!d) return 'unknown deadline';
  const days = Math.ceil((d.getTime() - Date.now()) / 86_400_000);
  if (days > 1) return `in ${days} days`;
  if (days === 1) return 'in 1 day';
  if (days === 0) return 'today';
  return 'deadline passed';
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
  return market.isYesNo ? 'YES' : market.outcomeLabel || 'Outcome 1';
}

function resolvedWord(market, outcome) {
  if (market.isYesNo) return outcome === 1 ? 'YES' : 'NO';
  return outcome === 1 ? market.outcomeLabel || 'Outcome 1' : market.otherOutcomeLabel || 'Outcome 2';
}

function confidenceText(conf, reported = true) {
  if (!reported || !isNum(conf)) return 'Confidence n/a';
  return `Confidence ${Math.round(conf * 100)}/100`;
}

function confidenceWord(conf) {
  if (!isNum(conf)) return '';
  if (conf >= 0.7) return 'high';
  if (conf >= 0.45) return 'moderate';
  return 'low';
}

/* ------------------------------------------------------------------ */
/* API and navigation                                                  */
/* ------------------------------------------------------------------ */

function apiResponse(response, data) {
  if (!response.ok || !data || data.ok === false) {
    const err = new Error(data?.error || `The server responded ${response.status}.`);
    err.status = response.status;
    err.hint = data?.hint || null;
    throw err;
  }
  return data;
}

async function api(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } });
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* unreadable response */
  }
  return apiResponse(response, data);
}

async function postJson(path, payload = {}) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* unreadable response */
  }
  return apiResponse(response, data);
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

function statusStamp(status) {
  const job = status?.aiJob;
  const jobKey = job ? `${job.id}:${job.status}:${job.finishedAt || ''}` : '';
  return [
    status?.lastRefreshAt || '',
    status?.ready ? '1' : '0',
    status?.ledger?.lastHash || '',
    status?.alertsCount ?? 0,
    jobKey,
  ].join('|');
}

async function rememberStatus() {
  try {
    const status = await api('/api/status');
    lastSeenStamp = statusStamp(status);
    aiJobRunning = status?.aiJob?.status === 'running';
  } catch {
    /* the next poll will retry */
  }
}

function schedulePoll(token) {
  clearPoll();
  const delay = aiJobRunning ? AI_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    if (token !== renderSeq) return;
    if (document.visibilityState !== 'hidden') {
      try {
        const status = await api('/api/status');
        if (token !== renderSeq) return;
        aiJobRunning = status?.aiJob?.status === 'running';
        const stamp = statusStamp(status);
        const path = location.pathname;
        const active = document.activeElement;
        const typing =
          active &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.tagName === 'SELECT' ||
            active.isContentEditable);
        if (stamp !== lastSeenStamp && path !== '/chat' && !typing) {
          await renderRoute({ silent: true });
          return;
        }
      } catch {
        /* keep the current view; the next poll retries */
      }
    }
    schedulePoll(token);
  }, delay);
}

/* ------------------------------------------------------------------ */
/* Shared components                                                   */
/* ------------------------------------------------------------------ */

function pill(text, cls = 'pill') {
  return h('span', { class: cls }, text);
}

function aiBadge(llm) {
  return h(
    'span',
    { class: `ai-badge ${llm?.configured ? 'on' : 'off'}` },
    llm?.configured ? `AI active · ${llm.model}` : 'AI not configured',
  );
}

function aiEstimateControl({ slug = null, status = null, label = 'Estimate with AI', compact = false } = {}) {
  const job = status?.aiJob || null;
  const running = job?.status === 'running';
  const ownsJob = running && (slug === null ? job.slug === null : job.slug === slug);
  const sameTarget = Boolean(job) && (slug === null ? job.slug === null : job.slug === slug);
  const btn = h(
    'button',
    {
      type: 'button',
      class: `ai-estimate-btn${compact ? ' ai-estimate-btn-compact' : ''}`,
      disabled: running || undefined,
      title: running && !ownsJob ? 'Another AI estimate is running.' : `${label} — runs in the background.`,
    },
    ownsJob ? 'Estimating…' : running && slug === null ? 'AI busy…' : label,
  );
  const msg = h('span', { class: 'ai-estimate-msg', role: 'status', 'aria-live': 'polite' });
  const setMsg = (text, kind = '') => {
    msg.className = `ai-estimate-msg${kind ? ` ${kind}` : ''}`;
    msg.textContent = text || '';
  };
  if (running) {
    if (ownsJob) setMsg('Reading recent news and estimating…', 'running');
    else if (slug === null) setMsg('Another AI estimate is already running.', '');
  } else if (job && sameTarget && job.status === 'error') {
    setMsg(job.hint ? `${job.error} ${job.hint}` : job.error || 'The AI estimate failed.', 'error');
  } else if (job && sameTarget && job.status === 'done' && job.message) {
    setMsg(job.message, '');
  }
  btn.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    btn.disabled = true;
    btn.textContent = 'Estimating…';
    setMsg('Reading recent news and estimating…', 'running');
    try {
      await postJson('/api/ai/estimate', slug === null ? {} : { slug });
      if (btn.isConnected) await renderRoute({ silent: true });
    } catch (err) {
      btn.disabled = false;
      btn.textContent = label;
      setMsg(err.hint ? `${err.message} ${err.hint}` : err.message || 'The AI estimate could not be started.', 'error');
    }
  });
  return h('div', { class: `ai-estimate${compact ? ' ai-estimate-compact' : ''}` }, btn, msg);
}

function edgeBadge(edge, extra = '') {
  if (!isNum(edge)) return h('span', { class: 'edge-badge edge-flat' }, '—');
  const cls = Math.abs(edge) < 0.005 ? 'edge-flat' : edge > 0 ? 'edge-up' : 'edge-down';
  const arrow = Math.abs(edge) < 0.005 ? '' : edge > 0 ? '↑ ' : '↓ ';
  return h('span', { class: `edge-badge ${cls} ${extra}`.trim() }, `${arrow}${pts(edge)}`);
}

function edgeDirectionText(edge, label) {
  if (!isNum(edge)) return '';
  if (Math.abs(edge) < 0.005) return 'AI aligned with the market';
  return edge > 0
    ? `The AI considers “${label}” more likely than the market`
    : `The AI considers “${label}” less likely than the market`;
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
    { class: 'chip-conf', title: reported && isNum(conf) ? `Confidence ${confidenceWord(conf)}` : 'Confidence not reported by the model' },
    confidenceMeter(conf),
    confidenceText(conf, reported),
  );
}

function dualBar(marketP, aiP) {
  const W = 200;
  const clamp = (v) => Math.max(0, Math.min(1, isNum(v) ? v : 0));
  const labels = `Market ${pct(marketP)}, AI ${isNum(aiP) ? pct(aiP) : 'not estimated'}`;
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
    { class: 'sparkline', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '7-day price history' },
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

function loadingBlock(text = 'Loading…') {
  return h('div', { class: 'loading-block', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', null, text));
}

function aiSetupNotice(status, { compact = false } = {}) {
  return h(
    'div',
    { class: 'notice warn', role: 'note' },
    h('strong', { class: 'notice-title' }, 'AI estimation not configured — no made-up predictions'),
    h(
      'p',
      { class: 'notice-body' },
      'No language-model key was detected. Polymarket prices, charts and news remain live, but the AI produces no probability until a model is connected.',
    ),
    compact
      ? null
      : h(
          'p',
          { class: 'notice-body' },
          'To enable AI: copy ',
          h('code', null, '.env.example'),
          ' to ',
          h('code', null, '.env'),
          ', set ',
          h('code', null, 'LLM_API_KEY'),
          ' (or a local OpenAI-compatible model, no key, via ',
          h('code', null, 'LLM_BASE_URL'),
          '), then restart the server.',
        ),
    h('pre', { 'aria-label': 'Minimal LLM configuration' }, 'LLM_API_KEY=sk-...\nLLM_BASE_URL=https://api.openai.com/v1\nLLM_MODEL=gpt-4o-mini'),
    h(
      'p',
      { class: 'notice-body' },
      h('a', { href: '/methodology' }, 'See the method and compatible providers →'),
    ),
  );
}

function errorPanel(err, retry = true) {
  return h(
    'div',
    { class: 'error-panel', role: 'alert' },
    h('span', { class: 'error-title' }, 'Could not load this page.'),
    h('span', { class: 'error-text' }, err?.message || 'Unknown error.'),
    err?.hint ? h('span', { class: 'error-text' }, err.hint) : null,
    retry ? h('button', { type: 'button', class: 'retry-btn', onClick: () => renderRoute() }, 'Retry') : null,
  );
}

function disclaimerBlock() {
  return h(
    'aside',
    { class: 'notice info', role: 'note' },
    h('strong', { class: 'notice-title' }, 'This is not financial advice.'),
    h(
      'p',
      { class: 'notice-body' },
      'A probability is an opinion, not a certainty. This site places no orders, does not allow betting and is not affiliated with Polymarket. Data comes from Polymarket public APIs and remains subject to its terms of use.',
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
/* SVG charts                                                          */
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
    'aria-label': 'Market probability and AI estimates over time',
  });

  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    const yy = y(tick);
    svg.appendChild(s('line', { class: 'chart-grid', x1: padL, x2: W - padR, y1: yy, y2: yy }));
    svg.appendChild(s('text', { class: 'chart-label', x: padL - 8, y: yy + 4, 'text-anchor': 'end' }, `${Math.round(tick * 100)}%`));
  }

  const fmtDay = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' });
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
        s('title', {}, `AI · ${dateLong(p.createdAt)} · ${pct(p.aiProbability)} (market ${pct(p.marketProbability)}, ${confidenceText(p.confidence, p.confidenceReported)})`),
      ),
    );
  }

  if (resolution && hist.length) {
    const lastT = hist[hist.length - 1].t * 1000;
    svg.appendChild(
      s(
        'circle',
        { class: 'chart-dot-outcome', cx: x(lastT).toFixed(1), cy: y(resolution.outcome === 1 ? 1 : 0).toFixed(1), r: 5 },
        s('title', {}, `Resolved ${resolvedWord(market, resolution.outcome)}`),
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
    'aria-label': 'Calibration curve: AI stated probability vs observed frequency',
  });

  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    svg.appendChild(s('line', { class: 'chart-grid', x1: padL, x2: W - padR, y1: y(tick), y2: y(tick) }));
    svg.appendChild(s('line', { class: 'chart-grid', x1: x(tick), x2: x(tick), y1: padT, y2: H - padB }));
    svg.appendChild(s('text', { class: 'chart-label', x: padL - 8, y: y(tick) + 4, 'text-anchor': 'end' }, `${Math.round(tick * 100)}%`));
    svg.appendChild(s('text', { class: 'chart-label', x: x(tick), y: H - padB + 18, 'text-anchor': 'middle' }, `${Math.round(tick * 100)}%`));
  }

  svg.appendChild(
    s('line', { class: 'chart-grid', x1: x(0), y1: y(0), x2: x(1), y2: y(1), 'stroke-dasharray': '5 5' }),
  );
  svg.appendChild(s('text', { class: 'chart-label', x: padL + innerW / 2, y: H - 8, 'text-anchor': 'middle' }, 'AI stated probability'));
  svg.appendChild(
    s(
      'text',
      { class: 'chart-label', x: 14, y: padT + innerH / 2, 'text-anchor': 'middle', transform: `rotate(-90 14 ${padT + innerH / 2})` },
      'Observed frequency',
    ),
  );

  for (const bin of bins || []) {
    if (!bin.n || !isNum(bin.meanPredicted) || !isNum(bin.observedRate)) continue;
    const r = 5 + Math.min(10, Math.sqrt(bin.n) * 2);
    const label = `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)}% · ${bin.n} resolved · stated ${pct(bin.meanPredicted)} · observed ${pct(bin.observedRate)}`;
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
/* Market cards                                                        */
/* ------------------------------------------------------------------ */

function disagreementCard(market, index) {
  const p = market.prediction;
  const label = issueWord(market);
  const href = `/market/${encodeURIComponent(market.slug || market.id)}`;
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
        pill(market.category?.label || 'Other', 'pill pill-cat'),
        h('span', { class: 'meta-muted' }, `Outcome “${label}” · deadline ${daysUntil(market.endDate)}`),
      ),
      h('h3', { class: 'rank-q' }, h('a', { href }, market.question)),
      h(
        'div',
        { class: 'compare' },
        h('div', { class: 'compare-bars' }, dualBar(market.price, p.aiProbability)),
        h(
          'div',
          { class: 'compare-legend' },
          h('span', { class: 'legend-item' }, h('i', { class: 'swatch swatch-market' }), `Market ${pct(market.price)}`),
          h('span', { class: 'legend-item' }, h('i', { class: 'swatch swatch-ai' }), `AI ${pct(p.aiProbability)}`),
        ),
      ),
      h('p', { class: 'rank-why' }, p.rationale),
      h(
        'div',
        { class: 'card-foot' },
        edgeBadge(p.edge),
        h('span', { class: 'edge-direction' }, edgeDirectionText(p.edge, label)),
        confidenceChip(p.confidence, p.confidenceReported),
        h('a', { class: 'card-link', href }, 'View analysis and sources →'),
      ),
    ),
  );
}

function marketCard(market, llmConfigured, status = null) {
  const p = market.prediction;
  const href = `/market/${encodeURIComponent(market.slug || market.id)}`;
  return h(
    'article',
    { class: 'market-card' },
    h(
      'div',
      { class: 'card-meta' },
      pill(market.category?.label || 'Other', 'pill pill-cat'),
      h('span', { class: 'meta-muted' }, `Deadline ${daysUntil(market.endDate)}`),
    ),
    h('h3', { class: 'market-q' }, h('a', { href }, market.question)),
    h(
      'div',
      { class: 'market-compare' },
      h(
        'div',
        { class: 'compare-rows' },
        h('span', { class: 'compare-row' }, h('span', { class: 'row-label' }, 'Market'), h('span', { class: 'row-val market-val' }, pct(market.price))),
        h(
          'span',
          { class: 'compare-row' },
          h('span', { class: 'row-label' }, 'AI'),
          h('span', { class: 'row-val ai-val' }, p ? pct(p.aiProbability) : '—'),
        ),
      ),
      dualBar(market.price, p ? p.aiProbability : null),
    ),
    p
      ? h('div', { class: 'card-foot' }, edgeBadge(p.edge), confidenceChip(p.confidence, p.confidenceReported))
      : h('div', { class: 'card-foot' }, h('span', { class: 'pending-pill' }, llmConfigured ? 'AI estimate pending' : 'AI not configured')),
    !p && llmConfigured ? aiEstimateControl({ slug: market.slug, status, compact: true }) : null,
    h(
      'div',
      { class: 'card-foot card-foot-sub' },
      h('span', { class: 'meta-muted' }, `24h vol. ${money(market.volume24h)}`),
      sparkline(market.history),
    ),
  );
}

function sortMarkets(markets, sort) {
  const list = [...markets];
  if (sort === 'volume') list.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0));
  else if (sort === 'end') list.sort((a, b) => (Date.parse(a.endDate) || Infinity) - (Date.parse(b.endDate) || Infinity));
  else if (sort === 'az') list.sort((a, b) => a.question.localeCompare(b.question, 'en'));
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
/* View: home (disagreement ranking)                                   */
/* ------------------------------------------------------------------ */

function heroBlock(status, data) {
  return h(
    'header',
    { class: 'hero' },
    h('p', { class: 'eyebrow' }, 'Live Polymarket · AI estimates'),
    h('h1', null, 'Where the AI disagrees with the crowd'),
    h(
      'p',
      { class: 'lede' },
      'For each tracked market, the AI estimates its own probability from news, without seeing the price. We then compare it with the Polymarket price: the gap is what makes the ranking interesting.',
    ),
    h(
      'div',
      { class: 'status-row' },
      aiBadge(data.llm),
      h('span', { class: 'status-chip' }, `Updated ${timeAgo(data.updatedAt || status.lastRefreshAt)}`),
      h('span', { class: 'status-chip' }, `${data.markets.length} tracked market${data.markets.length > 1 ? 's' : ''}`),
      h('a', { class: 'status-chip', href: '/alerts' }, `${status.alertsCount || 0} alert${(status.alertsCount || 0) > 1 ? 's' : ''}`),
      data.llm.configured ? h('span', { class: 'status-chip' }, `AI cycle ${timeAgo(data.llm.lastRunAt) || 'not run yet'}`) : null,
    ),
    data.llm.configured ? aiEstimateControl({ slug: null, status, label: 'Run AI estimate' }) : null,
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
        h('h2', null, 'Disagreement ranking'),
        h('p', { class: 'section-sub' }, 'Absolute gap between the AI probability and the market price. A positive edge means the AI considers the outcome more likely than the crowd.'),
      ),
    ),
  );

  if (predicted.length === 0) {
    if (!data.llm.configured) {
      section.appendChild(
        emptyCard(
          'No AI estimate yet',
          'The ranking will appear here as soon as a language model is configured and the first AI cycle has run. No figure is simulated without a model.',
        ),
      );
    } else {
      section.appendChild(
        emptyCard(
          'The first AI estimates are coming',
          `The AI cycle is active (${data.llm.model}) but no market has been estimated yet. The scheduler processes a few on each pass.`,
        ),
      );
      if (status?.ai?.lastError) {
        section.appendChild(notice('error', 'Latest AI cycle error', status.ai.lastError));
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
  document.title = 'Polymarket Predict — AI vs the market';

  const frag = document.createDocumentFragment();
  frag.appendChild(heroBlock(status, data));
  if (!data.llm.configured) frag.appendChild(aiSetupNotice(status));
  else if (status.lastError) {
    frag.appendChild(
      notice('error', 'Last refresh failed', `${status.lastError.message}${status.lastError.hint ? ` — ${status.lastError.hint}` : ''}`),
    );
  }

  if (!status.ready) {
    frag.appendChild(
      emptyCard(
        'First synchronization in progress…',
        'Polymarket markets, their prices and history will arrive in a few seconds. This page updates automatically.',
      ),
    );
    appRoot.replaceChildren(frag);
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
        h('h2', null, 'Tracked markets'),
        h('p', { class: 'section-sub' }, 'A preview of the most active markets tracked continuously. Full search and filters in the explorer.'),
      ),
      h('a', { class: 'card-link', href: '/markets' }, 'All markets →'),
    ),
  );
  const grid = h('div', { class: 'market-grid' });
  for (const market of sortMarkets(data.markets, 'edge').slice(0, 6)) {
    grid.appendChild(marketCard(market, data.llm.configured, status));
  }
  preview.appendChild(grid);
  frag.appendChild(preview);
  frag.appendChild(disclaimerBlock());

  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* View: market explorer                                               */
/* ------------------------------------------------------------------ */

async function viewMarkets(token) {
  const [status, data] = await Promise.all([api('/api/status'), api('/api/markets')]);
  if (token !== renderSeq) return;
  document.title = 'Tracked markets — Polymarket Predict';

  const params = new URLSearchParams(location.search);
  const filter = {
    category: params.get('category') || 'all',
    q: params.get('q') || '',
    sort: params.get('sort') || 'edge',
  };

  const seen = new Set();
  const cats = [{ slug: 'all', label: 'All', count: data.markets.length }];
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
      'Tracked markets',
      'Filter by category, search for a topic and sort by AI edge, volume or deadline. Prices come from the CLOB order book and history from the Polymarket Data API.',
      'Explorer',
    ),
  );
  if (!data.llm.configured) frag.appendChild(aiSetupNotice(status, { compact: true }));

  const listWrap = h('div', { class: 'market-grid' });
  const countEl = h('p', { class: 'result-count', 'aria-live': 'polite' });

  const chips = h('div', { class: 'filter-group', role: 'group', 'aria-label': 'Filter by category' });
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
    placeholder: 'Search for a market (e.g. Bitcoin, Fed, election…)',
    'aria-label': 'Search for a market',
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
      'aria-label': 'Sort markets',
      onChange: (event) => {
        filter.sort = event.target.value;
        paint();
      },
    },
    ...[
      ['edge', 'Largest AI edge'],
      ['volume', '24h volume'],
      ['end', 'Earliest deadline'],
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
    if (filter.category !== 'all') list = list.filter((m) => m.category?.slug === filter.category);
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
      listWrap.appendChild(emptyCard('No matching market', 'Try another search or another category.'));
    } else {
      for (const market of sorted) listWrap.appendChild(marketCard(market, data.llm.configured, status));
    }
    countEl.textContent = `${sorted.length} market${sorted.length > 1 ? 's' : ''} shown out of ${data.markets.length}`;

    const query = new URLSearchParams();
    if (filter.category !== 'all') query.set('category', filter.category);
    if (filter.q.trim()) query.set('q', filter.q.trim());
    if (filter.sort !== 'edge') query.set('sort', filter.sort);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    history.replaceState({}, '', `/markets${suffix}`);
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
/* View: market detail                                                 */
/* ------------------------------------------------------------------ */

function bookPanel(market) {
  const book = market.book;
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Order book (CLOB)'), h('span', { class: 'panel-sub' }, book ? `Captured ${timeAgo(book.updatedAt)}` : '')),
  );
  if (!book) {
    panel.appendChild(h('p', { class: 'book-empty' }, 'Order book unavailable: the displayed price comes from Gamma, which is less fresh than CLOB.'));
    return panel;
  }
  panel.appendChild(
    h(
      'div',
      { class: 'book-meta' },
      h('span', null, `Best bid ${pct(market.bestBid)}`),
      h('span', null, `Best ask ${pct(market.bestAsk)}`),
      h('span', null, `Spread ${isNum(market.spread) ? pts(market.spread) : '—'}`),
    ),
  );

  const side = (title, levels, kind) => {
    const wrap = h('div', { class: 'book-side' }, h('h4', null, title));
    if (!levels || levels.length === 0) {
      wrap.appendChild(h('p', { class: 'book-empty' }, 'No orders shown.'));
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
          h('td', null, `${fmtInt.format(level.size)} shares`),
        ),
      );
    }
    table.appendChild(body);
    wrap.appendChild(table);
    return wrap;
  };

  panel.appendChild(h('div', { class: 'book-grid' }, side('Bids', book.bids, 'bid'), side('Asks', book.asks, 'ask')));
  return panel;
}

function rulesPanel(market) {
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Resolution rules')),
  );
  const description = (market.description || '').trim();
  const snippet = market.rulesSnippet || '';
  if (snippet) panel.appendChild(h('p', { class: 'rules-snippet' }, snippet));
  else if (!description) panel.appendChild(h('p', { class: 'book-empty' }, 'Description not provided by Polymarket.'));

  if (description && description.length > snippet.length + 20) {
    panel.appendChild(
      h(
        'details',
        null,
        h('summary', null, 'Read full description'),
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
  addMeta('Deadline', `${dateLong(market.endDate)} (${daysUntil(market.endDate)})`);
  if (market.resolutionSource) {
    const safeSource = safeHttpUrl(market.resolutionSource);
    addMeta(
      'Resolution source',
      safeSource ? h('a', { href: safeSource, target: '_blank', rel: 'noopener noreferrer' }, market.resolutionSource) : market.resolutionSource,
    );
  }
  if (market.eventTitle) addMeta('Event', market.eventTitle);
  const polyUrl = safePolymarketUrl(market.url);
  if (polyUrl) {
    addMeta(
      'On Polymarket',
      h('a', { href: polyUrl, target: '_blank', rel: 'noopener noreferrer' }, 'View market on polymarket.com ↗'),
    );
  }
  if (meta.childElementCount) panel.appendChild(meta);
  return panel;
}

function whyPanel(prediction) {
  const panel = h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Why the AI thinks so'), prediction ? h('span', { class: 'panel-sub' }, `Estimated ${dateLong(prediction.createdAt)}`) : null),
  );
  if (!prediction) {
    panel.appendChild(h('p', { class: 'book-empty' }, 'No AI estimate has been produced for this market yet.'));
    return panel;
  }

  panel.appendChild(h('p', { class: 'why-text' }, prediction.rationale));

  if (prediction.factors && prediction.factors.length) {
    panel.appendChild(h('h3', { class: 'subhead' }, 'Key factors'));
    const list = h('ul', { class: 'factor-list' });
    for (const factor of prediction.factors) list.appendChild(h('li', null, factor));
    panel.appendChild(list);
  }

  panel.appendChild(h('h3', { class: 'subhead' }, 'Sources used'));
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
    panel.appendChild(h('p', { class: 'book-empty' }, 'The AI cited no specific source for this estimate.'));
  }

  const research = prediction.research;
  if (research) {
    const researchText = research.ok === false
      ? `Web research failed (${research.providerLabel || research.provider}): ${research.error || 'unavailable'}.`
      : `Web research: ${research.count} article${research.count > 1 ? 's' : ''} reviewed via ${research.providerLabel || research.provider} — query “${research.query}”.`;
    panel.appendChild(h('p', { class: 'small-note' }, researchText));
  }
  panel.appendChild(
    h(
      'p',
      { class: 'small-note' },
      `Model: ${prediction.model || 'unknown'} · estimate frozen in the ledger on ${dateLong(prediction.createdAt)}. The AI does not see the market price when estimating.`,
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
      h('h2', null, 'AI estimate history for this market'),
      h('span', { class: 'panel-sub' }, `${predictions.length} recorded estimate${predictions.length > 1 ? 's' : ''}`),
    ),
  );
  if (!predictions.length) {
    panel.appendChild(h('p', { class: 'book-empty' }, 'No estimate recorded for this market.'));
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
        h('th', { class: 'num' }, 'AI'),
        h('th', { class: 'num' }, 'Market'),
        h('th', { class: 'num' }, 'Edge'),
        h('th', { class: 'num' }, 'Confidence'),
        h('th', null, 'Status'),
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
        `Resolved ${resolvedWord(market, p.outcome)}`,
        h('span', { class: 'brier-line' }, `AI Brier ${brier(p.aiBrier)} · market ${brier(p.marketBrier)}`),
      );
    } else if (p.status === 'invalid') {
      statusCell = h('span', { class: 'status-invalid' }, 'Excluded (dated after deadline)');
    } else {
      statusCell = h('span', { class: 'status-pending' }, 'Pending resolution');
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
      'Each row is written to a public hash-chained ledger before resolution: it can no longer be edited or deleted. ',
      h('a', { href: '/history' }, 'View performance tracking →'),
    ),
  );
  return panel;
}

async function viewMarket(token, slug) {
  const [data, status] = await Promise.all([
    api(`/api/markets/${encodeURIComponent(slug)}`),
    api('/api/status'),
  ]);
  if (token !== renderSeq) return;
  const market = data.market;
  const predictions = data.predictions || [];
  const latest = predictions[0] || null;
  const resolution = data.resolution || null;
  const label = issueWord(market);
  document.title = `${market.question} — Polymarket Predict`;

  const frag = document.createDocumentFragment();
  frag.appendChild(h('a', { class: 'back-link', href: '/markets' }, '← All markets'));

  /* Header */
  const head = h(
    'header',
    { class: 'market-head' },
    h(
      'div',
      { class: 'card-meta' },
      pill(market.category?.label || 'Other', 'pill pill-cat'),
      resolution
        ? pill(`Resolved ${resolvedWord(market, resolution.outcome)}`, 'pill pill-resolved')
        : Date.parse(market.endDate) < Date.now()
          ? pill('Resolution pending', 'pill pill-warn')
          : pill('Open', 'pill pill-open'),
      h('span', { class: 'meta-muted' }, `Tracked outcome: “${label}”`),
    ),
    h('h1', { class: 'market-title' }, market.question),
    h(
      'div',
      { class: 'market-meta' },
      market.eventTitle ? h('span', null, market.eventTitle) : null,
      h('span', null, `Deadline: ${dateLong(market.endDate)} (${daysUntil(market.endDate)})`),
      safePolymarketUrl(market.url)
        ? h('a', { href: safePolymarketUrl(market.url), target: '_blank', rel: 'noopener noreferrer' }, 'Open on Polymarket ↗')
        : null,
    ),
  );
  if (data.fromLedgerOnly) {
    head.appendChild(
      notice('info', 'Closed market', 'This market is no longer in the tracked catalog: the displayed data comes from the snapshot frozen in the ledger at estimation time.'),
    );
  }
  frag.appendChild(head);

  /* Verdict: market vs AI */
  const sourceLabels = {
    'clob-book': 'CLOB price (order book)',
    'clob-midpoint': 'CLOB price (midpoint)',
    gamma: 'Gamma price (fallback)',
    snapshot: 'Ledger snapshot',
  };
  const verdict = h('section', { class: 'panel verdict', 'aria-label': 'Market and AI comparison' });
  if (resolution) {
    verdict.appendChild(
      h(
        'div',
        { class: 'verdict-resolved' },
        `Market resolved: ${resolvedWord(market, resolution.outcome)} — observed on ${dateLong(resolution.observedAt)} (source: Gamma).`,
      ),
    );
  }
  const grid = h('div', { class: 'verdict-grid' });

  grid.appendChild(
    h(
      'div',
      { class: 'verdict-col col-market' },
      h('span', { class: 'verdict-label' }, 'Market price'),
      h('span', { class: 'verdict-value verdict-market-value' }, pct(market.price)),
      h('span', { class: 'verdict-sub' }, `Implied probability of “${label}”`),
      h(
        'span',
        { class: 'verdict-sub' },
        `${sourceLabels[market.priceSource] || market.priceSource} · bid ${pct(market.bestBid)} / ask ${pct(market.bestAsk)}`,
      ),
    ),
  );

  const aiCol = h(
    'div',
    { class: 'verdict-col col-ai' },
    h('span', { class: 'verdict-label' }, 'AI estimate'),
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
    aiCol.appendChild(h('span', { class: 'verdict-sub' }, `Estimated on ${dateLong(latest.createdAt)} · ${latest.model || 'unknown model'}`));
  } else {
    aiCol.appendChild(
      h(
        'span',
        { class: 'verdict-sub' },
        data.llm.configured
          ? 'No estimate for this market yet: it is waiting its turn in the next AI cycle.'
          : 'AI not configured: no estimate produced (see the method to enable it).',
      ),
    );
  }
  const marketOpen = !resolution && !data.fromLedgerOnly && Date.parse(market.endDate) > Date.now();
  if (data.llm.configured && marketOpen) {
    aiCol.appendChild(
      aiEstimateControl({ slug: market.slug, status, label: latest ? 'New AI estimate' : 'Estimate with AI' }),
    );
  }
  grid.appendChild(aiCol);

  const edgeCol = h(
    'div',
    { class: 'verdict-col col-edge' },
    h('span', { class: 'verdict-label' }, 'Edge AI − market'),
  );
  if (latest) {
    edgeCol.appendChild(h('div', { class: 'verdict-meta-row' }, edgeBadge(latest.edge, 'edge-big')));
    edgeCol.appendChild(h('span', { class: 'edge-direction' }, edgeDirectionText(latest.edge, label)));
    edgeCol.appendChild(h('span', { class: 'verdict-sub' }, 'Gap in probability points, computed at estimation time.'));
  } else {
    edgeCol.appendChild(h('span', { class: 'verdict-value' }, '—'));
    edgeCol.appendChild(h('span', { class: 'verdict-sub' }, 'Available as of the first AI estimate.'));
  }
  grid.appendChild(edgeCol);
  verdict.appendChild(grid);
  frag.appendChild(verdict);

  /* Chart */
  const chartPanel = h(
    'section',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Probability over time'),
      h('span', { class: 'panel-sub' }, '7-day market price and AI estimates over time'),
    ),
  );
  const hist = market.history;
  if ((hist?.points?.length || 0) >= 2 || predictions.length) {
    chartPanel.appendChild(h('div', { class: 'chart-wrap' }, probabilityChart(market, predictions, resolution)));
    chartPanel.appendChild(
      h(
        'div',
        { class: 'chart-legend' },
        h('span', null, h('i', { class: 'legend-line' }), 'Market price'),
        h('span', null, h('i', { class: 'legend-dot' }), `AI estimates (${predictions.length})`),
        resolution ? h('span', null, h('i', { class: 'legend-dot legend-dot-outcome', 'aria-hidden': 'true' }), `Resolution: ${resolvedWord(market, resolution.outcome)}`) : null,
      ),
    );
    if (hist?.points?.length >= 2) {
      chartPanel.appendChild(
        h(
          'p',
          { class: 'chart-meta' },
          `Data API history: from ${dateShort(hist.from)} to ${dateShort(hist.to)} · minimum ${pct(hist.min?.p)} · maximum ${pct(hist.max?.p)}.`,
        ),
      );
    }
  } else {
    chartPanel.appendChild(h('p', { class: 'chart-empty' }, 'Price history unavailable for this market.'));
  }
  frag.appendChild(chartPanel);

  /* Why + order book/rules */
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
/* View: public history and performance                                */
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
  document.title = 'History & performance — Polymarket Predict';

  const stats = data.stats;
  const integrity = data.integrity;
  const frag = document.createDocumentFragment();

  frag.appendChild(
    pageHeader(
      'Public history & performance',
      'Each AI estimate is recorded with its date, before the market resolves, in an append-only hash-chained ledger. The scores below are computed from this ledger, with no possible tampering.',
      'Public proof',
    ),
  );

  if (integrity.valid) {
    frag.appendChild(
      h(
        'div',
        { class: 'integrity ok', role: 'status' },
        h('strong', null, 'Ledger intact'),
        h(
          'span',
          null,
          `SHA-256 chain verified over ${integrity.verifiedEntries} ${integrity.verifiedEntries > 1 ? 'entries' : 'entry'} · ${integrity.predictions} prediction${integrity.predictions > 1 ? 's' : ''} · ${integrity.resolutions} resolution${integrity.resolutions > 1 ? 's' : ''}.`,
        ),
        h('a', { href: '/methodology' }, 'How it works'),
      ),
    );
  } else {
    frag.appendChild(
      h(
        'div',
        { class: 'integrity bad', role: 'alert' },
        h('strong', null, 'Ledger tampered'),
        h(
          'span',
          null,
          `Chain broken at line ${(integrity.brokenAt ?? 0) + 1} (${integrity.reason || 'invalid hash'}). Only the ${integrity.verifiedEntries} earlier entries are taken into account in the scores.`,
        ),
      ),
    );
  }

  const delta = stats.brierDelta;
  const deltaClass = !isNum(delta) ? '' : delta < -1e-9 ? 'good' : delta > 1e-9 ? 'bad' : '';
  const deltaSub = !isNum(delta)
    ? 'Waiting for resolved markets'
    : delta < -1e-9
      ? 'The AI beats the market'
      : delta > 1e-9
        ? 'The market beats the AI'
        : 'Tie';

  frag.appendChild(
    h(
      'div',
      { class: 'metrics-grid' },
      metricCard(
        'Predictions',
        String(stats.total),
        `${stats.resolved} resolved · ${stats.pending} pending${stats.invalid ? ` · ${stats.invalid} excluded` : ''}`,
      ),
      metricCard('AI Brier', brier(stats.aiBrier), 'Lower is better (0.25 = chance)', 'ai'),
      metricCard('Market Brier', brier(stats.marketBrier), 'Polymarket price at prediction time', 'market'),
      metricCard('AI − market', signedBrier(delta), deltaSub, deltaClass),
      metricCard('Calibration (ECE)', brier(stats.ece), 'Average gap between stated and observed'),
    ),
  );

  if (stats.resolved === 0) {
    frag.appendChild(
      emptyCard(
        stats.total === 0
          ? 'No prediction recorded yet'
          : 'Scores will appear after the first resolutions',
        data.llm.configured
          ? 'No predicted market has resolved yet. The Brier score and calibration curve will fill in automatically as soon as resolutions are observed through Gamma. No performance is simulated or extrapolated.'
          : 'No AI model is configured, so no prediction is produced or recorded. The ledger stays empty and honest until a model is enabled.',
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
        h('h2', null, 'Calibration curve'),
        h('span', { class: 'panel-sub' }, 'AI stated probability vs actual frequency of resolved markets'),
      ),
    );
    const layout = h(
      'div',
      { class: 'calibration-layout' },
      h('div', { class: 'chart-wrap' }, calibrationChart(stats.calibration)),
    );
    const table = h('table', { class: 'calibration-table' });
    table.appendChild(
      h('thead', null, h('tr', null, h('th', null, 'Bin'), h('th', null, 'n'), h('th', null, 'Stated'), h('th', null, 'Observed'))),
    );
    const tbody = h('tbody');
    for (const bin of stats.calibration || []) {
      if (!bin.n) continue;
      tbody.appendChild(
        h(
          'tr',
          null,
          h('td', null, `${Math.round(bin.lo * 100)}–${Math.round(bin.hi * 100)}%`),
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
        h('p', { class: 'small-note' }, 'A point on the diagonal means that when the AI states 60%, the event happens about 60% of the time.'),
      ),
    );
    calibrationPanel.appendChild(layout);
    frag.appendChild(calibrationPanel);

    /* AI vs market */
    const maxBrier = Math.max(stats.aiBrier || 0, stats.marketBrier || 0, 0.05);
    const vs = h(
      'section',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'AI vs market'),
        h('span', { class: 'panel-sub' }, 'Brier score on resolved markets — shorter bar = better'),
      ),
    );
    vs.appendChild(
      h(
        'div',
        { class: 'vs-block' },
        h(
          'div',
          { class: 'vs-row' },
          h('span', { class: 'vs-label' }, 'AI'),
          hBar(stats.aiBrier, maxBrier, 'ai'),
          h('span', { class: 'vs-value ai-val' }, brier(stats.aiBrier)),
        ),
        h(
          'div',
          { class: 'vs-row' },
          h('span', { class: 'vs-label' }, 'Market'),
          hBar(stats.marketBrier, maxBrier, 'market'),
          h('span', { class: 'vs-value market-val' }, brier(stats.marketBrier)),
        ),
      ),
    );
    vs.appendChild(
      h(
        'p',
        { class: 'small-note' },
        `Over ${stats.resolved} resolved market${stats.resolved > 1 ? 's' : ''}: the AI gets a better Brier than the market ${stats.aiWins} time${stats.aiWins > 1 ? 's' : ''}, the market ${stats.marketWins} time${stats.marketWins > 1 ? 's' : ''}, ${stats.ties} tie${stats.ties > 1 ? 's' : ''}.`,
      ),
    );
    frag.appendChild(vs);
  }

  /* Prediction journal */
  const journal = h(
    'section',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Prediction journal'),
      h(
        'span',
        { class: 'panel-sub' },
        `${data.journalTotal ?? data.predictions.length} ${(data.journalTotal ?? data.predictions.length) > 1 ? 'entries' : 'entry'} in the ledger` +
          (data.journalTotal > data.predictions.length ? ` · ${data.predictions.length} most recent shown` : '') +
          ' · newest to oldest',
      ),
    ),
  );
  if (data.predictions.length === 0) {
    journal.appendChild(h('p', { class: 'book-empty' }, 'No prediction recorded yet.'));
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
          h('th', null, 'Market'),
          h('th', { class: 'num' }, 'AI'),
          h('th', { class: 'num' }, 'Market'),
          h('th', { class: 'num' }, 'Edge'),
          h('th', { class: 'num' }, 'Conf.'),
          h('th', null, 'Status'),
        ),
      ),
    );
    const tbody = h('tbody');
    for (const p of data.predictions) {
      const href = `/market/${encodeURIComponent(p.marketSlug || p.marketId)}`;
      let statusCell;
      if (p.status === 'resolved') {
        statusCell = h(
          'span',
          { class: 'status-resolved' },
          `Resolved ${p.isYesNo === false ? (p.outcome === 1 ? p.outcomeLabel : p.otherOutcomeLabel || 'other outcome') : p.outcome === 1 ? 'YES' : 'NO'}`,
          h('span', { class: 'brier-line' }, `AI Brier ${brier(p.aiBrier)} · market ${brier(p.marketBrier)}`),
        );
      } else if (p.status === 'invalid') {
        statusCell = h('span', { class: 'status-invalid' }, 'Excluded (dated after deadline)');
      } else {
        statusCell = h('span', { class: 'status-pending' }, 'Pending');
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
      'A prediction dated after the market deadline is automatically excluded from the scores. Resolutions come only from the official closing of markets on Gamma.',
    ),
  );
  frag.appendChild(journal);
  frag.appendChild(disclaimerBlock());

  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* View: alerts                                                        */
/* ------------------------------------------------------------------ */

async function viewAlerts(token) {
  const data = await api('/api/alerts');
  if (token !== renderSeq) return;
  document.title = 'Alerts — Polymarket Predict';

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Alerts',
      'Sudden price moves and large gaps between the AI estimate and the market. Thresholds are configurable server-side.',
      'Signals',
    ),
  );

  const thresholds = data.thresholds || {};
  frag.appendChild(
    h(
      'p',
      { class: 'section-sub' },
      `Current thresholds: move ≥ ${absPts(thresholds.movePoints)} · AI/market gap ≥ ${absPts(thresholds.edgePoints)} with confidence ≥ ${Math.round((thresholds.minConfidence ?? 0) * 100)}/100 · cooldown ${thresholds.cooldownHours ?? 6} h.`,
    ),
  );

  if (!data.alerts.length) {
    frag.appendChild(
      emptyCard(
        'No alerts yet',
        'Alerts are created on each refresh cycle when a market moves sharply or the AI/market gap exceeds the threshold.',
      ),
    );
  } else {
    const list = h('div', { class: 'alert-list' });
    for (const alert of data.alerts) {
      const href = `/market/${encodeURIComponent(alert.marketSlug || alert.marketId)}`;
      const typeLabel = alert.type === 'move' ? 'Sharp move' : 'AI / market disagreement';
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
            isEdge && isNum(alert.confidence) ? h('span', null, `Confidence ${Math.round(alert.confidence * 100)}/100`) : null,
            h('span', null, dateLong(alert.createdAt)),
            h('a', { href }, 'View market →'),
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
/* View: method                                                        */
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
  document.title = 'Methodology — Polymarket Predict';
  const settings = status?.settings || {};
  const llm = status?.llm || { configured: false };

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Methodology, proof and disclaimers',
      'How the AI forms its estimates, how the public ledger prevents tampering, and what this site does not do.',
      'Transparency',
    ),
  );

  frag.appendChild(
    methodSection(
      '1. Find value, do not repeat the odds',
      h(
        'p',
        null,
        'For each tracked market, the AI receives the question, the resolution rules, the deadline and a list of recent news articles. It never sees the Polymarket price when estimating: it produces its own probability, a confidence score, the sources it used and a short plain-language explanation.',
      ),
      h('p', null, 'The edge is then computed: ', h('span', { class: 'formula' }, 'edge = AI probability − market price'), '. A positive edge means the AI considers the outcome more likely than the crowd.'),
    ),
  );

  frag.appendChild(
    methodSection(
      '2. Data and update cadence',
      h(
        'ul',
        null,
        h('li', null, h('strong', null, 'Gamma API'), ' — market catalog, categories (tags), resolution rules, close time and final outcome.'),
        h('li', null, h('strong', null, 'CLOB API'), ' — order book and real-time prices (best bid/ask, midpoint).'),
        h('li', null, h('strong', null, 'Data API'), ' — 7-day price history for charts. The old CLOB history endpoint was retired (HTTP 410), so we use its official replacement.'),
        h('li', null, 'Web research: Google News RSS by default (public, no key); Brave Search or Webz.io if a key is provided.'),
      ),
      h(
        'p',
        null,
        `Pages read a cache; AI calls only happen on the scheduled cycle or when you explicitly click “Run AI estimate” or “Estimate with AI”. A refresh cycle runs every ${settings.refreshMinutes ?? 10} min (prices, histories, resolutions, alerts) and the AI cycle every ${settings.aiRefreshMinutes ?? 120} min, with a budget of ${settings.aiMaxPerCycle ?? 4} markets per pass and at most ${settings.marketsLimit ?? 24} tracked markets. A market is re-estimated only after ${settings.aiMinIntervalMinutes ?? 90} min, unless its price moved by more than ${Math.round((settings.aiReestimateMovePoints ?? 0.07) * 100)} pts.`,
      ),
      h(
        'p',
        null,
        'A manual estimate runs the same pipeline immediately (news research, forecast, hash-chained ledger entry) and the page updates as soon as it finishes; it never bypasses the ledger or the resolution rules.',
      ),
      h(
        'p',
        null,
        'For an external cron: ',
        h('code', null, 'npm run refresh'),
        ' runs the same cycle (disable the internal scheduler with ',
        h('code', null, 'SCHEDULER=off'),
        ').',
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '3. Prove it works — with no way to cheat',
      h(
        'p',
        null,
        'Every prediction is appended to ',
        h('code', null, 'data/ledger.jsonl'),
        ', an append-only ledger where each line contains the SHA-256 hash of the previous line and of its own content. Any change to a past line breaks the chain: the History page reports it and excludes unverified entries from the scores. No API route can edit or delete an entry.',
      ),
      h(
        'ul',
        null,
        h('li', null, 'Timestamp: every prediction carries the server date of its recording. A prediction dated after the market deadline is automatically excluded from the scores.'),
        h('li', null, 'Resolution: added later as a separate event, only when Gamma reports the market closed with a final 0/1 outcome.'),
        h('li', null, h('strong', null, 'Brier score'), ': ', h('span', { class: 'formula' }, 'mean of (probability − outcome)²'), '. 0 = perfect, 0.25 = chance for a binary question, lower = better. The same calculation is applied to the market price recorded at prediction time.'),
        h('li', null, h('strong', null, 'Calibration'), ': per 10% bin, mean AI stated probability vs actual frequency of resolved markets; ECE summarizes the weighted average gap.'),
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '4. Enable or change the AI model',
      h(
        'p',
        null,
        'The pipeline works with any OpenAI-compatible API (OpenAI, OpenRouter, Groq, Mistral, Baseten, DeepSeek, Ollama or LM Studio locally). Copy ',
        h('code', null, '.env.example'),
        ' to ',
        h('code', null, '.env'),
        ' (file ignored by Git, never exposed by the API) and set:',
      ),
      h('pre', { class: 'code-block' }, 'LLM_API_KEY=sk-...\nLLM_BASE_URL=https://api.openai.com/v1\nLLM_MODEL=gpt-4o-mini'),
      h(
        'p',
        null,
        'Local model without a key: ',
        h('code', null, 'LLM_BASE_URL=http://127.0.0.1:11434/v1'),
        ' and ',
        h('code', null, 'LLM_MODEL=llama3.1'),
        ' (Ollama) or the LM Studio port. Then restart the server or run ',
        h('code', null, 'npm run refresh -- --ai'),
        '.',
      ),
      h(
        'p',
        null,
        'Current state: ',
        h('strong', null, llm.configured ? `AI active (${llm.label})` : 'AI not configured'),
        '. Without a configured model, no estimate is produced or invented: the site says so clearly and keeps displaying live market data.',
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '5. Known limitations',
      h(
        'ul',
        null,
        h('li', null, 'A market price is not the truth: it is an implied probability that can be wrong.'),
        h('li', null, 'Coverage is limited to the most active binary markets in a few categories; extreme markets (price below 3% or above 97%) are excluded.'),
        h('li', null, 'The AI can be wrong, misread a resolution rule or overweight a news item. Sources are article titles and metadata, not full text.'),
        h('li', null, 'Resolutions are observed on the next cycle; a market may remain “pending” for a few hours after closing.'),
        h('li', null, 'Polymarket public APIs can change without notice.'),
      ),
    ),
  );

  frag.appendChild(
    methodSection(
      '6. Disclaimer and data terms of use',
      h(
        'p',
        null,
        h('strong', null, 'This site does not provide financial advice.'),
        ' Probabilities and edges are published for information and research purposes. No order is placed, no betting is possible here, and this site is neither affiliated with nor sponsored by Polymarket.',
      ),
      h(
        'p',
        null,
        'Market data comes from Polymarket public APIs (Gamma, CLOB, Data) and remains the property of Polymarket. Its use, including public display or redistribution, is governed by ',
        h('a', { href: 'https://polymarket.com/tos', target: '_blank', rel: 'noopener noreferrer' }, 'Polymarket Terms of Use'),
        ' and the ',
        h('a', { href: 'https://docs.polymarket.com', target: '_blank', rel: 'noopener noreferrer' }, 'developer documentation'),
        '. Check these terms — as well as the laws applicable in your jurisdiction — before any public deployment. Read accesses to public data require no API key and we do not access any private data.',
      ),
      h(
        'p',
        null,
        'Links to press articles point to their respective publishers; titles and excerpts belong to their authors.',
      ),
    ),
  );

  frag.appendChild(disclaimerBlock());
  appRoot.replaceChildren(frag);
}

/* ------------------------------------------------------------------ */
/* View: AI chat                                                       */
/* ------------------------------------------------------------------ */

const CHAT_STORE_KEY = 'pm-chat-v1';
const CHAT_MAX_STORED = 24;
const CHAT_MAX_QUESTION = 500;
const CHAT_SUGGESTIONS = [
  'What are the biggest disagreements between the AI and the market?',
  'Who will win the 2027 French election?',
  'Summarize the recent alerts.',
  'Will the Fed cut rates in January 2027?',
];

function sanitizeStoredMarkets(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m === 'object' && typeof m.question === 'string')
    .slice(0, 8)
    .map((m) => ({
      ref: String(m.ref || ''),
      id: String(m.id || ''),
      slug: typeof m.slug === 'string' ? m.slug : null,
      question: m.question,
      url: typeof m.url === 'string' ? m.url : null,
      category: typeof m.category === 'string' ? m.category : null,
      outcomeLabel: typeof m.outcomeLabel === 'string' ? m.outcomeLabel : 'YES',
      marketProbability: isNum(m.marketProbability) ? m.marketProbability : null,
      aiProbability: isNum(m.aiProbability) ? m.aiProbability : null,
      edge: isNum(m.edge) ? m.edge : null,
      confidence: isNum(m.confidence) ? m.confidence : null,
      confidenceReported: m.confidenceReported === true,
      endDate: typeof m.endDate === 'string' ? m.endDate : null,
      source: typeof m.source === 'string' ? m.source : 'tracked',
      updatedAt: typeof m.updatedAt === 'string' ? m.updatedAt : null,
    }));
}

function sanitizeStoredMessage(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const content = typeof message.content === 'string' ? message.content.trim().slice(0, 8000) : '';
  if (!content) return null;
  if (message.role === 'user') return { role: 'user', content };
  return {
    role: 'assistant',
    content,
    markets: sanitizeStoredMarkets(message.markets),
    model: typeof message.model === 'string' ? message.model : null,
    createdAt: typeof message.createdAt === 'string' ? message.createdAt : null,
  };
}

function loadChatState() {
  let messages = [];
  try {
    const raw = JSON.parse(sessionStorage.getItem(CHAT_STORE_KEY) || '[]');
    if (Array.isArray(raw)) messages = raw.map(sanitizeStoredMessage).filter(Boolean).slice(-CHAT_MAX_STORED);
  } catch {
    messages = [];
  }
  return { messages, pending: false, error: null, abort: null };
}

const chatState = loadChatState();
const chatSubscribers = new Set();

function saveChatState() {
  try {
    if (!chatState.messages.length) sessionStorage.removeItem(CHAT_STORE_KEY);
    else sessionStorage.setItem(CHAT_STORE_KEY, JSON.stringify(chatState.messages.slice(-CHAT_MAX_STORED)));
  } catch {
    /* storage unavailable or full: the conversation stays in memory */
  }
}

function notifyChat() {
  for (const fn of [...chatSubscribers]) {
    try {
      fn();
    } catch {
      chatSubscribers.delete(fn);
    }
  }
}

async function sendChat(rawQuestion) {
  const question = String(rawQuestion ?? '').replace(/\s+/g, ' ').trim();
  if (!question || chatState.pending) return;
  if (question.length > CHAT_MAX_QUESTION) {
    chatState.error = { message: `Question too long (${CHAT_MAX_QUESTION} characters maximum).`, hint: null };
    notifyChat();
    return;
  }

  chatState.error = null;
  chatState.messages.push({ role: 'user', content: question });
  saveChatState();
  chatState.pending = true;
  chatState.abort = new AbortController();
  const timeoutId = setTimeout(() => chatState.abort?.abort(), 95_000);
  notifyChat();

  const historyPayload = chatState.messages.slice(-5).map((message) => ({
    role: message.role,
    content:
      message.role === 'assistant'
        ? String(message.content).slice(0, 1600)
        : String(message.content).slice(0, CHAT_MAX_QUESTION),
  }));

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: historyPayload }),
      signal: chatState.abort.signal,
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data || data.ok !== true) {
      chatState.error = {
        message: data?.error || `The server responded ${response.status}.`,
        hint: data?.hint || null,
      };
    } else {
      chatState.messages.push({
        role: 'assistant',
        content: String(data.answer || '').trim(),
        markets: sanitizeStoredMarkets(data.markets),
        model: typeof data.model === 'string' ? data.model : null,
        createdAt: typeof data.generatedAt === 'string' ? data.generatedAt : new Date().toISOString(),
      });
      saveChatState();
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      chatState.error = { message: 'Response interrupted.', hint: null };
    } else {
      chatState.error = {
        message: 'Could not reach the local server.',
        hint: 'Check that it is still running: npm run web.',
      };
    }
  } finally {
    clearTimeout(timeoutId);
    chatState.pending = false;
    chatState.abort = null;
    notifyChat();
  }
}

function chatFocusMarket(ref, button) {
  const card = button.closest?.('.chat-msg')?.querySelector?.(`.chat-market-card[data-ref="${ref}"]`);
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  card.classList.add('chat-highlight');
  setTimeout(() => card.classList.remove('chat-highlight'), 1200);
}

function renderChatInline(parent, text, marketMap) {
  const pattern = /(\[M\d+\]|\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s<>()]+)/g;
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > lastIndex) parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    const token = match[0];
    if (/^\[M\d+\]$/.test(token)) {
      const ref = token.slice(1, -1);
      const market = marketMap.get(ref);
      if (market) {
        parent.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: 'chat-cite',
              title: `View market ${ref}: ${market.question}`,
              onClick: (event) => chatFocusMarket(ref, event.currentTarget),
            },
            token,
          ),
        );
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else if (token.startsWith('**')) {
      parent.appendChild(h('strong', null, token.slice(2, -2)));
    } else if (token.startsWith('`')) {
      parent.appendChild(h('code', { class: 'chat-inline-code' }, token.slice(1, -1)));
    } else {
      const trailing = token.match(/[.,;:!?]+$/)?.[0] || '';
      const urlPart = token.slice(0, token.length - trailing.length);
      const safe = safeHttpUrl(urlPart);
      if (safe) {
        parent.appendChild(h('a', { href: safe, target: '_blank', rel: 'noopener noreferrer' }, urlPart));
        if (trailing) parent.appendChild(document.createTextNode(trailing));
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) parent.appendChild(document.createTextNode(text.slice(lastIndex)));
}

function renderChatRichText(text, marketMap) {
  const wrap = h('div', { class: 'chat-rich' });
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let list = null;
  let listTag = null;
  let paragraphLines = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const paragraph = h('p');
    paragraphLines.forEach((line, i) => {
      if (i) paragraph.appendChild(document.createTextNode(' '));
      renderChatInline(paragraph, line, marketMap);
    });
    wrap.appendChild(paragraph);
    paragraphLines = [];
  };
  const closeList = () => {
    list = null;
    listTag = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      closeList();
      continue;
    }
    const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
    const numbered = trimmed.match(/^\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (listTag !== tag) {
        list = h(tag);
        wrap.appendChild(list);
        listTag = tag;
      }
      const item = h('li');
      renderChatInline(item, bullet ? bullet[1] : numbered[1], marketMap);
      list.appendChild(item);
      continue;
    }
    closeList();
    if (/^#{1,6}\s+/.test(trimmed)) {
      flushParagraph();
      const heading = h('p', { class: 'chat-heading' });
      renderChatInline(heading, trimmed.replace(/^#{1,6}\s+/, ''), marketMap);
      wrap.appendChild(heading);
      continue;
    }
    paragraphLines.push(trimmed);
  }
  flushParagraph();
  return wrap;
}

function chatMarketCard(market) {
  // A market found live is not necessarily in the tracked cache: its internal
  // page would not exist, so we only link to Polymarket.
  const isTracked = market.source !== 'live';
  const href =
    isTracked && (market.slug || market.id) ? `/market/${encodeURIComponent(market.slug || market.id)}` : null;
  const external = safePolymarketUrl(market.url);
  const card = h('article', { class: 'chat-market-card', dataset: { ref: market.ref } });
  card.appendChild(
    h(
      'div',
      { class: 'chat-market-head' },
      h('span', { class: 'chat-market-ref' }, market.ref || 'M'),
      market.category ? pill(market.category, 'pill pill-cat') : null,
      market.source === 'live'
        ? h('span', { class: 'meta-muted' }, 'Found on Polymarket')
        : market.source === 'both'
          ? h('span', { class: 'meta-muted' }, 'Tracked · live price')
          : null,
    ),
  );
  card.appendChild(
    h('h4', { class: 'chat-market-q' }, href ? h('a', { href }, market.question) : market.question),
  );
  const metrics = h('div', { class: 'chat-market-metrics' });
  metrics.appendChild(
    h(
      'span',
      null,
      h('span', { class: 'row-label' }, 'Market'),
      ' ',
      h('span', { class: 'row-val market-val' }, isNum(market.marketProbability) ? pct(market.marketProbability) : '—'),
    ),
  );
  if (isNum(market.aiProbability)) {
    metrics.appendChild(
      h(
        'span',
        null,
        h('span', { class: 'row-label' }, 'AI'),
        ' ',
        h('span', { class: 'row-val ai-val' }, pct(market.aiProbability)),
      ),
    );
  }
  if (isNum(market.edge)) metrics.appendChild(edgeBadge(market.edge));
  if (market.confidenceReported && isNum(market.confidence)) {
    metrics.appendChild(h('span', { class: 'meta-muted' }, `Confidence ${Math.round(market.confidence * 100)}/100`));
  }
  if (market.endDate) metrics.appendChild(h('span', { class: 'meta-muted' }, `Deadline ${daysUntil(market.endDate)}`));
  card.appendChild(metrics);
  if (href || external) {
    card.appendChild(
      h(
        'div',
        { class: 'chat-market-foot' },
        href ? h('a', { class: 'card-link', href }, 'View market page →') : null,
        external
          ? h('a', { class: 'chat-ext-link', href: external, target: '_blank', rel: 'noopener noreferrer' }, 'Polymarket ↗')
          : null,
      ),
    );
  }
  return card;
}

function chatMessageEl(message) {
  const isUser = message.role === 'user';
  const article = h('article', { class: `chat-msg ${isUser ? 'chat-msg-user' : 'chat-msg-assistant'}` });
  article.appendChild(
    h('span', { class: `chat-avatar ${isUser ? 'avatar-user' : 'avatar-ai'}`, 'aria-hidden': 'true' }, isUser ? 'Y' : 'AI'),
  );
  const body = h('div', { class: 'chat-body' });
  if (isUser) {
    const bubble = h('div', { class: 'chat-bubble' });
    const parts = String(message.content)
      .split(/\n+/)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) bubble.appendChild(h('p', null, part));
    body.appendChild(bubble);
  } else {
    const markets = Array.isArray(message.markets) ? message.markets : [];
    const marketMap = new Map(markets.map((market) => [market.ref, market]));
    body.appendChild(h('div', { class: 'chat-bubble' }, renderChatRichText(message.content, marketMap)));
    if (markets.length) {
      const list = h('div', { class: 'chat-markets', 'aria-label': 'Polymarket markets used' });
      for (const market of markets) list.appendChild(chatMarketCard(market));
      body.appendChild(list);
    }
    const meta = [];
    if (message.model) meta.push(`AI · ${message.model}`);
    if (message.createdAt) meta.push(timeAgo(message.createdAt));
    if (meta.length) body.appendChild(h('p', { class: 'chat-meta' }, meta.join(' · ')));
  }
  article.appendChild(body);
  return article;
}

function renderChatLog(container, status) {
  container.classList.toggle('is-empty', !chatState.messages.length && !chatState.pending && !chatState.error);
  container.replaceChildren();
  if (!chatState.messages.length) {
    container.appendChild(
      h(
        'div',
        { class: 'chat-empty' },
        h('span', { class: 'chat-empty-dot', 'aria-hidden': 'true' }),
        h('h2', null, 'What do you want to know about Polymarket?'),
        h(
          'p',
          null,
          'I answer from tracked markets, live prices, AI estimates and alerts. If the topic is not tracked, I look for matching public markets on Polymarket.',
        ),
        h(
          'div',
          { class: 'chat-suggestions' },
          ...CHAT_SUGGESTIONS.map((question) =>
            h(
              'button',
              {
                type: 'button',
                class: 'chat-suggestion',
                disabled: !status?.aiConfigured || chatState.pending,
                onClick: () => sendChat(question),
              },
              question,
            ),
          ),
        ),
      ),
    );
  } else {
    for (const message of chatState.messages) container.appendChild(chatMessageEl(message));
  }
  if (chatState.pending) {
    container.appendChild(
      h(
        'article',
        { class: 'chat-msg chat-msg-assistant' },
        h('span', { class: 'chat-avatar avatar-ai', 'aria-hidden': 'true' }, 'AI'),
        h(
          'div',
          { class: 'chat-body' },
          h(
            'div',
            { class: 'chat-bubble chat-pending-bubble' },
            h('span', { class: 'spinner', 'aria-hidden': 'true' }),
            h('span', null, 'Searching Polymarket and writing the answer…'),
          ),
        ),
      ),
    );
  }
  if (chatState.error) {
    container.appendChild(
      h(
        'div',
        { class: 'notice error chat-error', role: 'alert' },
        h('strong', { class: 'notice-title' }, 'The answer could not be retrieved'),
        h('p', { class: 'notice-body' }, chatState.error.message || 'Unknown error.'),
        chatState.error.hint ? h('p', { class: 'notice-body' }, chatState.error.hint) : null,
      ),
    );
  }
  container.scrollTop = container.scrollHeight;
}

async function viewChat(token) {
  const status = await api('/api/status');
  if (token !== renderSeq) return;
  document.title = 'Chat — Polymarket Predict';
  const configured = Boolean(status.aiConfigured);

  const frag = document.createDocumentFragment();
  frag.appendChild(
    pageHeader(
      'Polymarket Chat',
      'Ask a question: the AI answers from tracked markets, its estimates, alerts and, when needed, public markets found on Polymarket.',
      'AI assistant',
    ),
  );
  frag.appendChild(
    h(
      'div',
      { class: 'status-row' },
      aiBadge(status.llm),
      h('span', { class: 'status-chip' }, `${status.marketsCount} tracked markets`),
      h('span', { class: 'status-chip' }, `${status.alertsCount} alerts`),
    ),
  );
  if (!configured) frag.appendChild(aiSetupNotice(status));

  const logEl = h('div', {
    class: 'chat-log',
    role: 'log',
    'aria-live': 'polite',
    'aria-label': 'Conversation with the AI',
  });
  const clearBtn = h('button', { type: 'button', class: 'chat-clear', hidden: true }, 'Clear conversation');
  const textarea = h('textarea', {
    id: 'chat-input',
    class: 'chat-input',
    rows: '2',
    maxlength: String(CHAT_MAX_QUESTION),
    placeholder: configured
      ? 'e.g. Who will win the 2027 French election?'
      : 'AI not configured — add an LLM key then restart the server.',
    'aria-label': 'Your question',
    disabled: !configured,
  });
  const sendBtn = h('button', { type: 'submit', class: 'chat-send' }, 'Send');
  const stopBtn = h('button', { type: 'button', class: 'chat-stop', hidden: true }, 'Stop');
  const counter = h('span', { class: 'chat-counter' }, `0 / ${CHAT_MAX_QUESTION}`);
  const form = h(
    'form',
    { class: 'chat-form', novalidate: true },
    h('div', { class: 'chat-compose-row' }, textarea, h('div', { class: 'chat-actions' }, sendBtn, stopBtn)),
    h(
      'div',
      { class: 'chat-foot' },
      h('span', null, 'Enter to send · Shift+Enter for a new line'),
      counter,
    ),
  );
  const panel = h(
    'section',
    { class: 'panel chat-panel', 'aria-label': 'AI chat' },
    h(
      'div',
      { class: 'chat-head' },
      h(
        'div',
        null,
        h('h2', { class: 'section-title' }, 'Conversation'),
        h(
          'p',
          { class: 'panel-sub' },
          'Answers based on the available Polymarket data; always check the market rules.',
        ),
      ),
      clearBtn,
    ),
    logEl,
    form,
  );
  frag.appendChild(panel);
  frag.appendChild(
    h(
      'p',
      { class: 'small-note' },
      'The AI can be wrong or misread a market rule. Its answers are not financial advice; this site does not allow betting.',
    ),
  );
  appRoot.replaceChildren(frag);

  const sync = () => {
    if (!logEl.isConnected) {
      chatSubscribers.delete(sync);
      return;
    }
    renderChatLog(logEl, status);
    clearBtn.hidden = chatState.messages.length === 0;
    clearBtn.disabled = chatState.pending;
    sendBtn.hidden = chatState.pending;
    stopBtn.hidden = !chatState.pending;
    sendBtn.disabled = !configured || chatState.pending || !textarea.value.trim();
    textarea.disabled = !configured || chatState.pending;
    counter.textContent = `${textarea.value.length} / ${CHAT_MAX_QUESTION}`;
  };
  chatSubscribers.add(sync);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (chatState.pending) return;
    const question = textarea.value.trim();
    if (!question) {
      textarea.focus();
      return;
    }
    textarea.value = '';
    sendChat(question);
  });
  textarea.addEventListener('input', () => {
    counter.textContent = `${textarea.value.length} / ${CHAT_MAX_QUESTION}`;
    sendBtn.disabled = !configured || chatState.pending || !textarea.value.trim();
  });
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (chatState.pending) return;
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    }
  });
  clearBtn.addEventListener('click', () => {
    if (chatState.pending) return;
    chatState.messages = [];
    chatState.error = null;
    saveChatState();
    notifyChat();
    textarea.focus();
  });
  stopBtn.addEventListener('click', () => chatState.abort?.abort());

  sync();
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

function viewNotFound() {
  document.title = 'Unknown page — Polymarket Predict';
  appRoot.replaceChildren(
    emptyCard('Unknown page', 'The requested address does not exist.', h('p', null, h('a', { href: '/' }, '← Back to home'))),
  );
}

async function renderRoute({ silent = false } = {}) {
  const token = ++renderSeq;
  clearPoll();
  const scrollY = window.scrollY;
  const path = location.pathname;
  const isHome = path === '/';
  const isChat = path === '/chat';
  const isMarkets = path === '/markets';
  const marketMatch = path.match(/^\/market\/([^/]+)\/?$/);
  const isHistory = path === '/history';
  const isAlerts = path === '/alerts';
  const isMethod = path === '/methodology';

  setActiveNav(isHome ? '/' : isChat ? '/chat' : isMarkets ? '/markets' : isHistory ? '/history' : isAlerts ? '/alerts' : isMethod ? '/methodology' : marketMatch ? '/markets' : '');
  if (!silent) appRoot.replaceChildren(loadingBlock());

  try {
    if (isHome) await viewHome(token);
    else if (isChat) await viewChat(token);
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
  if (token !== renderSeq) return;
  if (silent) window.scrollTo({ top: scrollY, behavior: 'auto' });
  await rememberStatus();
  if (token === renderSeq) schedulePoll(token);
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
