/**
 * LE point d'entrée du moteur — un seul, appelé par le CLI et par l'interface web.
 *
 * Il possède ce qui ne doit jamais diverger entre les deux :
 *   - la lecture de .env (clé LLM, DNS, délais) AVANT les imports réseau ;
 *   - les réglages par défaut (top, pool, modèle) ;
 *   - l'enchaînement retrieve() → composeAnswer() → renderBrief().
 *
 * Les deux entrées appelaient auparavant le pipeline chacune de leur côté :
 * le web ignorait .env et répondait « aucun modèle configuré » là où le CLI
 * ajoutait une analyse. Un seul propriétaire supprime cette classe de dérive.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Charge un fichier .env sans dépendance. Les variables déjà définies gagnent. */
export function loadDotEnv(file = fileURLToPath(new URL('../.env', import.meta.url))) {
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

// Avant les imports réseau : http.js lit son délai à l'import, llm.js sa clé à l'appel.
loadDotEnv();
const { retrieve } = await import('./retrieve.js');
const { composeAnswer } = await import('./answer.js');
const { renderBrief } = await import('./render.js');
const { disableLlm } = await import('./llm.js');

/** Défauts uniques du produit — le CLI et le web n'en ont plus. */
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

  // L'interrupteur reste global (le rerank de retrieval l'interroge) : le poser
  // ici garantit qu'aucun appelant ne peut l'oublier.
  disableLlm(!useLlm);

  const result = await run.retrieve(question, { top, poolPages, log });
  const brief = await run.composeAnswer(result, { useLlm, log });
  const text = run.renderBrief(brief, { color });
  return { question: brief.question, kind: brief.kind, text, brief, result };
}
