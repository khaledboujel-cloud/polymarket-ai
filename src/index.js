#!/usr/bin/env node
/**
 * Point d'entrée unique.
 *
 *   node src/index.js "Qui sera le président de la France en 2027 ?"
 *
 * Pipeline : question → marchés Polymarket (retrieve.js) → réponse sourcée
 * (answer.js) → affichage (render.js). Aucune clé API n'est nécessaire.
 */
import { execSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { DEFAULTS, askQuestion } from './engine.js';

// Console Windows : passe en UTF-8 pour que les accents s'affichent.
if (process.platform === 'win32' && process.stdout.isTTY) {
  try {
    execSync('chcp 65001', { stdio: 'ignore' });
  } catch {
    /* sans effet si le shell ne le permet pas */
  }
}

const USAGE = `
Polymarket Predict — répond à une question de prédiction avec les marchés Polymarket.

USAGE
  node src/index.js "Votre question ?" [options]

EXEMPLES
  node src/index.js "Qui sera le président de la France en 2027 ?"
  node src/index.js "La Fed va-t-elle baisser les taux en janvier 2027 ?"
  node src/index.js "Bitcoin au-dessus de 100 000 dollars fin 2026 ?" --top 8
  node src/index.js "Le PSG gagne la Ligue des champions ?" --json

OPTIONS
  -n, --top <n>     Nombre de marchés à retenir (défaut ${DEFAULTS.top})
      --pool <n>    Pages de 100 marchés liquides à balayer (défaut ${DEFAULTS.poolPages})
      --json        Sortie JSON complète (données + réponse)
      --no-llm      Désactive tout appel modèle (rerank compris), même avec une clé
      --no-color    Désactive les couleurs
      --debug       Trace la récupération et le scoring sur stderr
  -h, --help        Affiche cette aide
      --version     Version

CONFIGURATION (optionnelle)
  LLM_API_KEY / LLM_BASE_URL / LLM_MODEL   analyse par un modèle compatible OpenAI
  POLYMARKET_DNS=auto|doh|system           résolution DNS (défaut : DoH puis système)
  POLYMARKET_RESOLVE="host=ip,…"           force des IP précises
`;

function fail(message, { hint, debug, error } = {}) {
  process.stderr.write(`\n✖ ${message}\n`);
  if (hint) process.stderr.write(`\n${hint}\n`);
  if (debug && error?.stack) process.stderr.write(`\n${error.stack}\n`);
  process.exitCode = 1;
}

/** JSON allégé : l'historique complet (des centaines de points) est résumé. */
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
        top: { type: 'string', short: 'n', default: '6' },
        pool: { type: 'string', default: '2' },
        json: { type: 'boolean', default: false },
        'no-llm': { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        debug: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    fail(err.message, { hint: 'Utilisez --help pour voir les options.' });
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
  if (showProgress) process.stderr.write('⏳ Interrogation de Polymarket…');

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
