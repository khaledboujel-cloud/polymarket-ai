# Polymarket Predict — AI vs the market

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](https://nodejs.org)
[![Zero dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen.svg)](#)

A local web app (Node.js ≥ 20, **zero dependencies**, zero build) that tracks real
**Polymarket** markets and shows, for each one, **the probability estimated by AI**
from news, the market-implied probability, and the resulting **gap (“edge”)** —
with a tamper-evident public history and performance tracking.

> ⚠️ **This is not financial advice.** Information and research tool only: no
> betting, no orders, no affiliation with Polymarket. Data comes from Polymarket's
> public APIs and remains subject to its
> [terms of use](https://polymarket.com/tos).

## Quick start

```bash
cd polymarket-ai
npm run web
# → http://127.0.0.1:8787
```

On startup, the server runs an initial synchronization in the background
(Gamma + CLOB + Data API) and then repeats it every 10 minutes; the page updates
on its own. AI estimates can also be triggered on demand from the home page
(“Run AI estimate”), a pending market card or a market page (“Estimate with AI”).
For a one-off run (or via cron):

```bash
npm run refresh            # markets, resolutions, AI cycle if due, alerts
npm run refresh -- --ai    # force the AI cycle
npm run refresh -- --no-ai # market data only
npm run refresh -- --only <slug> --ai   # target a specific market
```

### Enable the AI

Without a configured model, the site runs in **market-data-only mode** and says
so clearly: **no probability is made up**. To enable estimates, copy
`.env.example` to `.env` and provide any OpenAI-compatible API (OpenAI,
OpenRouter, Groq, Mistral, DeepSeek, Baseten, or Ollama / LM Studio locally):

```ini
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

OpenRouter with its free models (free key at https://openrouter.ai/keys), with
automatic fallback if the first one is unavailable:

```ini
LLM_API_KEY=sk-or-v1-...
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_MODEL=nvidia/nemotron-3.5-super-vl:free
LLM_FALLBACK_MODELS=nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free,google/gemma-4-31b-it:free
LLM_REASONING=off
```

Local model without a key (detected automatically):

```ini
LLM_BASE_URL=http://127.0.0.1:11434/v1   # Ollama
LLM_MODEL=llama3.1
```

`.env` is ignored by Git and is never exposed by the API. Then restart the
server or run `npm run refresh -- --ai`. The **Method** page of the site also
details the configuration.

## What the product does

### 1. Find value, don't repeat the odds

- For each tracked market, the AI receives the question, the resolution rules,
  the deadline and a list of recent news articles. **The Polymarket price is
  never given to it**: it forms its own probability.
- It returns strict JSON: `probability` (0–100), `confidence` (0–100),
  `summary` (a short explanation in plain language), `factors` and the `sources`
  it actually used (indices validated server-side).
- **Edge** = AI probability − market price (in points). A positive edge means
  the AI considers the outcome more likely than the crowd.
- Web research: **Google News RSS** by default (public, no key); Brave Search
  or Webz.io if a key is provided (`NEWS_PROVIDER`, `BRAVE_SEARCH_API_KEY`,
  `WEBZ_API_TOKEN`). The titles, publishers, dates and links used are frozen
  into the prediction.

### 2. Prove it works — with no way to cheat

- Every prediction is appended to `data/ledger.jsonl` (append-only),
  **chained with SHA-256 hashes** (`prevHash` + `hash` per line). Any past
  modification breaks the chain: the History page reports it and excludes
  unverified entries from the scores.
- Every prediction carries the server timestamp of its recording. A prediction
  dated **after the market deadline** (or after the observed resolution) is
  automatically **excluded from the scores**.
- Resolutions are added later as separate events, only when Gamma reports the
  market closed with a final 0/1 outcome.
- No API route can edit or delete an entry; `POST`, `PUT`, `DELETE`, `PATCH` on
  the API return `405`.
- **History** page: AI vs market Brier score, calibration curve (10 bins), ECE,
  number of AI/market wins, full prediction journal with status and per-row
  Brier score.
  - Brier = mean of `(probability − outcome)²` (0 is perfect, 0.25 is chance for
    a binary question, lower is better).

### 3. Data and technical details

| Source | Use |
|---|---|
| **Gamma API** (`gamma-api.polymarket.com`) | Catalog by category (tags), resolution rules, close time and final outcome |
| **CLOB API** (`clob.polymarket.com`) | Order book (`/book`), best bid/ask, midpoint |
| **Data API** (`data-api.polymarket.com`) | 7-day price history (`/v2/prices-history`) — the old CLOB endpoint was retired (HTTP 410) |
| **Google News RSS** (plus optional Brave/Webz) | Per-market news research |

- **Cache**: pages read `data/cache/markets.json`, `alerts.json`,
  `status.json` — **no visit triggers an AI call**.
- **Scheduler**: markets every `REFRESH_MINUTES` (10 min), AI cycle every
  `AI_REFRESH_MINUTES` (120 min) with an `AI_MAX_PER_CYCLE` budget (4
  markets/pass) and early re-estimation when the price moves by more than
  `AI_REESTIMATE_MOVE_POINTS` (7 points). A market is re-estimated only after
  `AI_MIN_INTERVAL_MINUTES` (90 min).
- **External cron**: `SCHEDULER=off npm run web` and then, for example:
  ```cron
  */10 * * * * cd /path/to/polymarket-ai && SCHEDULER=off npm run refresh --silent >> /var/log/pm-refresh.log 2>&1
  ```
- **Alerts** (`/alerts`): strong move (≥ 8 points over 24 h or since the previous
  quote, 6 h cooldown) and large AI/market gap (≥ 15 points with confidence
  ≥ 50/100).
- **Categories**: Politics, Crypto, Sports, Economy, Tech, World, Culture
  (Gamma tags `politics`, `crypto`, `sports`, `economy`, `tech`, `world`,
  `pop-culture`), with one active binary market per event, prices between 3 %
  and 97 %, minimum liquidity/volume, and a future deadline.

### 4. User experience

A fast, framework-free, mobile-friendly English interface, light/dark theme
(`light-dark()`), strict CSP (`self` only, no inline scripts or styles):

| Route | Content |
|---|---|
| `/` | **Disagreement ranking**: markets where \|AI − market\| is largest, with edge, confidence, short explanation; preview of tracked markets |
| `/chat` | **AI chat**: ask a question in English; the AI answers from tracked markets, their estimates, alerts and, for an untracked topic, public markets found live on Polymarket (cited markets shown as cards, conversation kept in the tab) |
| `/markets` | Explorer: search, category filters, sort (AI edge, 24 h volume, deadline, A→Z) |
| `/market/:slug` | Market vs AI vs edge verdict, **evolution chart** (7-day price + AI points), “Why the AI thinks so”, clickable sources, CLOB order book, resolution rules, prediction history |
| `/history` | Ledger integrity, AI vs market Brier score, calibration curve, prediction journal |
| `/alerts` | Strong moves and AI/market disagreements, active thresholds |
| `/methodology` | Pipeline, data, proof, AI configuration, limits, disclaimers and Polymarket terms |

### 5. Disclaimers and terms of use

- Permanent banner and reminders on every page: **this is not financial
  advice**, no betting, no orders, no affiliation with Polymarket.
- Data comes from Polymarket's public APIs and remains its property; any public
  display or redistribution must comply with
  [Polymarket's terms of use](https://polymarket.com/tos) and its
  [developer documentation](https://docs.polymarket.com). Also check the laws
  applicable in your jurisdiction.
- The read accesses used are public (no Polymarket key, no private data).

## Configuration (`.env`)

All variables are optional; see [.env.example](.env.example). Main ones:

| Variable | Default | Effect |
|---|---|---|
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | — / OpenAI / `gpt-4o-mini` | OpenAI-compatible AI model (local endpoint accepted without a key) |
| `LLM_FALLBACK_MODELS` | — | OpenRouter: up to 2 fallback models, comma-separated |
| `LLM_REASONING` | — | `off` disables reasoning on hybrid models (OpenRouter) |
| `NEWS_PROVIDER` | `auto` | `auto`, `google`, `brave`, `webz` |
| `BRAVE_SEARCH_API_KEY`, `WEBZ_API_TOKEN` | — | Optional news providers |
| `REFRESH_MINUTES` | `10` | Market refresh cadence (prices, histories, resolutions, alerts) |
| `AI_REFRESH_MINUTES` | `120` | AI cycle cadence |
| `AI_MAX_PER_CYCLE` | `4` | Budget of estimated markets per cycle (`0` = none) |
| `AI_MIN_INTERVAL_MINUTES` | `90` | Minimum delay between two estimates of the same market |
| `AI_REESTIMATE_MOVE_POINTS` | `0.07` | Re-estimate if the price moves by ≥ 7 points |
| `MARKETS_PER_CATEGORY`, `MARKETS_LIMIT` | `3`, `24` | Tracked catalog size |
| `ALERT_MOVE_POINTS`, `ALERT_EDGE_POINTS`, `ALERT_MIN_CONFIDENCE`, `ALERT_COOLDOWN_HOURS` | `0.08`, `0.15`, `0.5`, `6` | Alert thresholds |
| `DATA_DIR` | `./data` | Cache + append-only ledger (mount on a persistent volume in production) |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | Server listen address |
| `SCHEDULER` | `on` | `off` disables the internal scheduler |
| `POLYMARKET_DNS`, `POLYMARKET_RESOLVE`, `POLYMARKET_TIMEOUT_MS` | `auto`, —, `20000` | Network resolution (see below) |

## HTTP API

Market data routes are read-only. AI actions (`/api/chat`, `/api/ask`,
`/api/ai/estimate`) only run when explicitly requested with `POST`.

| Route | Response |
|---|---|
| `GET /api/status` | Real state: whether AI is configured, last refresh, errors, settings, ledger integrity, on-demand AI job (`aiJob`) |
| `GET /api/markets?category=&q=` | Tracked markets + latest prediction (AI, market, edge, confidence, sources), history and order book |
| `GET /api/markets/:slug` | Market detail (even when closed, from the ledger) + all its scored predictions + resolution |
| `GET /api/history` | Integrity, statistics (Brier, ECE, calibration), last 300 journal predictions |
| `GET /api/alerts` | Alerts and active thresholds |
| `POST /api/chat` | AI chat: `{ messages: [{ role, content }, …] }` (or `{ question }`) → answer, cited markets and model used; never writes to the ledger |
| `POST /api/ai/estimate` | On-demand AI estimate (`Content-Type: application/json`): `{ "slug": "…" }` targets one tracked market, `{}` selects the next due markets. Starts the regular refresh pipeline in the background and returns `202 { ok: true, job }`; progress and result are exposed as `aiJob` in `/api/status`, and the prediction is appended to the ledger |
| `POST /api/ask` | Legacy question-answering tool (page `/ask`) |

## Internal structure

```
src/
├── config.js       # settings read on demand (env), categories
├── http.js         # HTTPS + DNS-over-HTTPS (ANJ blocking in France) + retries
├── polymarket.js   # Gamma (categories, resolution), CLOB (book, midpoint), Data API (history)
├── markets.js      # tracked-market selection, normalization, enrichment, downsampling
├── research.js     # news: Google News RSS + optional Brave/Webz
├── llm.js          # OpenAI-compatible client (chat, JSON extraction)
├── chat.js         # AI chat: Polymarket context (tracked + live), prompt, cited markets
├── forecast.js     # price-free prompt, JSON validation, sources, confidence
├── ledger.js       # append-only SHA-256 chained ledger (predictions + resolutions)
├── scoring.js      # Brier, calibration, ECE, anti-cheat exclusions
├── alerts.js       # strong moves, AI/market gaps, cooldown
├── refresh.js      # full pipeline + `npm run refresh` CLI
├── scheduler.js    # in-process scheduler
├── server.js       # pages + API (read, /api/chat, /api/ask, /api/ai/estimate)
└── engine.js, index.js, retrieve.js, relevance.js, answer.js, render.js,
    concepts.js, format.js, text.js   # legacy question-answering tool (CLI + /ask)
public/
├── index.html, app.css, app.js     # dashboard (vanilla SPA, CSP self) + chat
└── ask/                            # legacy question-answering interface
test/                               # 139 offline tests + 3 live tests (LIVE=1)
data/                               # created at runtime (ignored by Git)
```

### Ledger format (`data/ledger.jsonl`)

Each line is JSON: `{ ...entry, prevHash, hash }` where
`hash = SHA-256(prevHash + "\n" + canonical JSON of the entry without hash)`.
The first entry points to `000…0`. Two entry types:

- `prediction`: `createdAt`, `marketId`, `marketSlug`, `question`, `category`,
  `marketProbability`, `aiProbability`, `edge`, `confidence`, `rationale`,
  `factors`, `sources`, `model`, `research`, `marketEndDate`, `snapshot`.
- `resolution`: `createdAt` (observation date), `marketId`, `outcome` (0/1),
  `observedPrice`, `closedTime`, `source: "gamma"`.

## Network: French DNS blocks Polymarket

In France, some ISPs redirect `polymarket.com` (and its subdomains) to an
“illegal offer” page from the ANJ: the TLS certificate no longer matches. Like
the legacy question-answering tool, this site resolves hosts via
**DNS-over-HTTPS** (Cloudflare then Google) before connecting, with a silent
fallback to the system DNS. Settings: `POLYMARKET_DNS=auto|doh|system`,
`POLYMARKET_RESOLVE="host=ip,…"`. Use these settings in compliance with your
network rules and applicable law.

## Tests and verification status

```bash
npm test                  # 139 offline tests are run; 3 live tests are skipped unless LIVE=1
LIVE=1 npm run test:live  # 3 tests against the real Polymarket APIs + news
```

**Verified live in this environment:**

- Gamma (markets, categories, rules), CLOB (`/book`), Data API
  (`/v2/prices-history`) and Gamma resolution on a real closed market.
- Full refresh: 21 real markets (3 per category), CLOB prices, 7-day histories,
  real move alerts, cache and status.
- Real news research via Google News RSS.
- Full flow **real market → real news → OpenAI-compatible client → chained
  ledger → scores** via `LIVE=1 npm run test:live`, with a **local
  OpenAI-compatible (stub) server**: the real AI provider was unreachable
  without a key, so the estimate produced by that test is **not** from a real
  model.
- Interface tested in the browser (home, markets, detail + chart, history,
  alerts, method, mobile 390 px) with no console errors.

**Not verified (to do with your keys):**

- Call to a real LLM provider (OpenAI, OpenRouter, Mistral, Ollama…): no key
  was present in the environment. The pipeline is ready: just fill in `.env`.
- Brier / calibration scores on **actually resolved** markets: the shipped
  ledger is empty (no made-up predictions without AI). The resolved branches of
  the interface were verified with temporary demo data.

## Known limitations

- A market price is an implied probability, not the truth; the AI can be wrong,
  misread a rule, or overweight a news item.
- Sources are article titles and metadata (not full text).
- Coverage is limited to the most active binary markets in 7 categories;
  extreme prices (< 3 % or > 97 %) are excluded.
- A resolution is observed on the next cycle; a market may remain “pending” for
  some time after closing.
- Storage is a local file (`DATA_DIR`): on ephemeral hosting, mount a persistent
  volume to keep the public ledger.
- Polymarket's public APIs can change without notice.

## Legacy question-answering tool

The original CLI and the `/ask` page are kept: ask a question, and the tool
finds relevant Polymarket markets and answers with the implied odds (no API key
needed).

```bash
node src/index.js "Who will be the president of France in 2027?"
node src/index.js "Will Bitcoin be above 100,000 dollars by the end of 2026?" --json
```

Options: `--top <n>`, `--pool <n>`, `--json`, `--no-llm`, `--no-color`,
`--debug`, `--help`. The tool shares the same Polymarket client, the same `.env`
and the same DoH resolution as the dashboard.

## Hosting on Cloudflare Workers (Freebuff Sites)

The repository ships a Cloudflare Workers port of the server in
`src/worker/`, deployed with a D1 database (`DB`) and the static files from
`public/` (`ASSETS`).

- **Build**: `npm run build:worker` → `dist/worker.js` (esbuild bundle; Node-only
  modules are stubbed, HTTP uses the runtime `fetch`, storage uses D1).
- **Storage**: table `ledger` stores one row per hash-chained ledger line;
  table `kv` stores the cache, alerts, status, AI job and refresh lock.
- **Background refresh**: runs on demand in `ctx.waitUntil()` when the cache is
  older than `REFRESH_MINUTES` (triggered by API reads), and via
  `GET|POST /api/cron` (point an external cron at it every 10 minutes).
- **Configuration**: set `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` (and
  optional `LLM_FALLBACK_MODELS`, `LLM_REASONING`) as Worker secrets/variables.
  Worker defaults keep the catalog lean inside the subrequest budget
  (`MARKETS_PER_CATEGORY=2`, `MARKETS_LIMIT=14`, `AI_MAX_PER_CYCLE=1`).
- **Local verification**: `npx wrangler dev` (config in `wrangler.toml`,
  `run_worker_first = true`).
- **Deployment manifest**: `sites-manifest.json` (entrypoint, `nodejs_compat`,
  `dist/worker.js`, `public/`).

On the managed Node deployment (`npm run web`), the local file ledger under
`DATA_DIR` remains the source of truth.

## License

MIT © [khaledboujel](https://github.com/khaledboujel). See [LICENSE](LICENSE).
