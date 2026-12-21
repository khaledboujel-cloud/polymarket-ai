#!/usr/bin/env node
/**
 * Single CLI entry point.
 *
 *   node src/index.js "Who will be the president of France in 2027?"
 *
 * Pipeline: question → Polymarket markets (retrieve.js) → sourced answer
 * (answer.js) → display (render.js). No API key is required.
 */
import { execSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { DEFAULTS, askQuestion } from './engine.js';

// Windows console: switch to UTF-8 so accents display correctly.
if (process.platform === 'win32' && process.stdout.isTTY) {
  try {
    execSync('chcp 65001', { stdio: 'ignore' });
  } catch {
    /* no effect if the shell does not allow it */
  }
}

const USAGE = `
Polymarket Predict — answers a prediction question using Polymarket markets.

USAGE
  node src/index.js "Your question?" [options]

EXAMPLES
  node src/index.js "Who will be the president of France in 2027?"
  node src/index.js "Will the Fed cut rates in January 2027?"
  node src/index.js "Will Bitcoin be above $100,000 by the end of 2026?" --top 8
  node src/index.js "Will PSG win the Champions League?" --json

OPTIONS
  -n, --top <n>     Number of markets to keep (default ${DEFAULTS.top})
      --pool <n>    Pages of 100 liquid markets to scan (default ${DEFAULTS.poolPages})
      --json        Full JSON output (data + answer)
      --no-llm      Disable every model call (including rerank), even with a key
      --no-color    Disable colors
      --debug       Trace retrieval and scoring on stderr
  -h, --help        Show this help
      --version     Version

CONFIGURATION (optional)
  LLM_API_KEY / LLM_BASE_URL / LLM_MODEL   analysis by an OpenAI-compatible model
  POLYMARKET_DNS=auto|doh|system           DNS resolution (default: DoH then system)
  POLYMARKET_RESOLVE="host=ip,…"           force specific IPs
`;

function fail(message, { hint, debug, error } = {}) {
  process.stderr.write(`\n✖ ${message}\n`);
  if (hint) process.stderr.write(`\n${hint}\n`);
  if (debug && error?.stack) process.stderr.write(`\n${error.stack}\n`);
  process.exitCode = 1;
}

/** Lightweight JSON: the full history (hundreds of points) is summarized. */
function toJsonBrief(brief) {
  return {
    ...brief,
    markets: brief.markets.map((market) => {
      const { history, ...rest } = market;
      return {
        ...rest,
        history: history
          ? {
              interval: history.interval,
              from: history.from,
              to: history.to,
              firstPrice: history.firstPrice,
              lastPrice: history.lastPrice,
              delta: history.delta,
              points: history.points.length,
            }
          : null,
      };
    }),
    field: brief.field
      ? {
          ...brief.field,
          entries: brief.field.entries.map(({ rules, rulesSnippet, history, ...rest }) => rest),
        }
      : null,
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        top: { type: 'string', short: 'n' },
        pool: { type: 'string' },
        json: { type: 'boolean', default: false },
        'no-llm': { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        debug: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    fail(err.message, { hint: 'Use --help to see available options.' });
    return;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (values.version) {
    process.stdout.write('polymarket-predict 1.0.0\n');
    return;
  }

  const question = positionals.join(' ').trim();
  if (!question) {
    process.stdout.write(USAGE);
    process.exitCode = 2;
    return;
  }

  const debug = values.debug;
  const log = debug ? (message) => process.stderr.write(`[debug] ${message}\n`) : () => {};
  const color = !values['no-color'] && process.stdout.isTTY;

  const showProgress = !values.json && process.stderr.isTTY;
  if (showProgress) process.stderr.write('⏳ Querying Polymarket…');

  try {
    const { brief, text } = await askQuestion(question, {
      top: values.top,
      poolPages: values.pool,
      useLlm: !values['no-llm'],
      color,
      log,
    });

    if (showProgress) process.stderr.write('\r\x1b[K');

    process.stdout.write(values.json ? `${JSON.stringify(toJsonBrief(brief), null, 2)}\n` : text);
  } catch (err) {
    if (showProgress) process.stderr.write('\r\x1b[K');
    fail(err.message, { hint: err.hint, debug, error: err });
  }
}

await main();
