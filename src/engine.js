/**
 * THE engine entry point — a single one, called by the CLI and the web UI.
 *
 * It owns everything that must never diverge between the two:
 *   - reading .env (LLM key, DNS, timeouts) BEFORE the network imports;
 *   - default settings (top, pool, model);
 *   - the retrieve() → composeAnswer() → renderBrief() chain.
 *
 * Both entry points used to call the pipeline on their own: the web ignored
 * .env and answered "no model configured" where the CLI added analysis.
 * A single owner removes this whole class of drift.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function defaultEnvFile() {
  try {
    return fileURLToPath(new URL('../.env', import.meta.url));
  } catch {
    // Runtime without a file:// module URL (Cloudflare Workers): no .env file.
    return '.env';
  }
}

/** Load a .env file without dependencies. Already-defined variables win. */
export function loadDotEnv(file = defaultEnvFile()) {
  if (!existsSync(file)) return false;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

// Before network imports: http.js reads its timeout at import time, llm.js its key at call time.
loadDotEnv();
const { retrieve } = await import('./retrieve.js');
const { composeAnswer } = await import('./answer.js');
const { renderBrief } = await import('./render.js');
const { disableLlm } = await import('./llm.js');

/** Single product defaults — the CLI and the web no longer own any. */
export const DEFAULTS = Object.freeze({ top: 6, poolPages: 2, useLlm: true });

const LIMITS = { top: [1, 15], poolPages: [1, 6] };

function clamp(value, [min, max]) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function resolveOptions({ top, poolPages, useLlm } = {}) {
  return {
    top: clamp(top, LIMITS.top) ?? DEFAULTS.top,
    poolPages: clamp(poolPages, LIMITS.poolPages) ?? DEFAULTS.poolPages,
    useLlm: useLlm ?? DEFAULTS.useLlm,
  };
}

/**
 * @param {string} question
 * @param {{top?: number, poolPages?: number, useLlm?: boolean, color?: boolean,
 *          log?: (message: string) => void,
 *          deps?: {retrieve: Function, composeAnswer: Function, renderBrief: Function}}} options
 * @returns {Promise<{question: string, kind: string, text: string, brief: object, result: object}>}
 */
export async function askQuestion(question, options = {}) {
  const { top, poolPages, useLlm } = resolveOptions(options);
  const { log = () => {}, color = false, deps } = options;
  const run = deps || { retrieve, composeAnswer, renderBrief };

  // The switch is global (retrieval's rerank checks it): setting it here
  // guarantees no caller can forget it.
  disableLlm(!useLlm);

  const result = await run.retrieve(question, { top, poolPages, log });
  const brief = await run.composeAnswer(result, { useLlm, log });
  const text = run.renderBrief(brief, { color });
  return { question: brief.question, kind: brief.kind, text, brief, result };
}
