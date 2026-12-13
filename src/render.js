/** Affichage terminal de la réponse (couleurs ANSI facultatives). */
import { bar, dateLabel, money, pct } from './format.js';

const RULE = '─'.repeat(74);

function palette(enabled) {
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    magenta: wrap('35'),
  };
}

/** Retourne à la ligne avec une indentation « suspendue » propre. */
function wrapText(text, width = 92, indent = '') {
  const pad = ' '.repeat(indent.length);
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && (pad + candidate).length > width) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  if (!lines.length) return '';
  return lines.map((l, i) => `${i === 0 ? indent : pad}${l}`).join('\n');
}

function section(title, icon, color) {
  return `\n${color(`${icon} ${title}`)}`;
}

function truncate(text, max) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function renderField(entries, color) {
  const nameWidth = Math.min(30, Math.max(...entries.map((e) => (e.groupTitle || e.question).length), 8));
  return entries
    .map((entry, index) => {
      const name = truncate(entry.groupTitle || entry.question, nameWidth).padEnd(nameWidth);
      const prob = pct(entry.probability).padStart(6);
      return ` ${color.dim(`${index + 1}.`)} ${name} ${color.bold(prob)}  ${color.cyan(bar(entry.probability))} ${color.dim(`[${entry.citation}]`)}`;
    })
    .join('\n');
}

/**
 * @param {object} brief
 * @param {{color?: boolean}} options
 */
export function renderBrief(brief, { color = true } = {}) {
  const c = palette(color);
  const out = [];
  const p = brief.primary;

  out.push(c.dim(RULE));
  out.push(`${c.bold('QUESTION')}  ${c.yellow(brief.question)}`);
  out.push(c.dim(RULE));

  // --- Verdict ---
  out.push(section('RÉPONSE', '🎯', c.green));
  out.push(wrapText(brief.headline, 92));
  if (brief.conclusion) out.push(`\n${c.bold(c.green(wrapText(brief.conclusion, 90, ' → ')))}`);
  if (brief.modelEstimate) {
    const m = brief.modelEstimate;
    const market = p?.probability ?? null;
    const delta = market !== null ? m.probability - market : null;
    const range = m.low !== null && m.high !== null ? ` (${pct(m.low)} – ${pct(m.high)})` : '';
    out.push(
      c.magenta(
        `\n Estimation du modèle : ${pct(m.probability)}${range}` +
          (delta === null ? '' : ` · écart avec le marché : ${(delta * 100).toFixed(1).replace('.', ',')} pts`),
      ),
    );
  }

  // --- Classement, fiche marché, ou explication du refus ---
  if (brief.kind === 'none') {
    out.push(section('POURQUOI CE REFUS', '🔎', c.yellow));
    out.push(wrapText(brief.explanation || '', 92, ' '));
    const nearest = brief.nearMisses?.[0];
    if (nearest) {
      out.push(`\n ${c.dim(`Marché le plus proche (non retenu) : « ${nearest.question} » — pertinence ${nearest.score}/100`)}`);
      if (nearest.url) out.push(c.dim(`      ${nearest.url}`));
    }
  } else if (brief.field) {
    out.push(section(`CLASSEMENT — ${brief.field.title}`, '📊', c.cyan));
    out.push(renderField(brief.field.entries, c));
    const meta = [
      `${brief.field.count} issues valorisées`,
      `somme ${pct(brief.field.summedProbability)}`,
      brief.field.endDate ? `échéance ${dateLabel(brief.field.endDate)}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    out.push(c.dim(` ${meta}`));
  } else if (p) {
    out.push(section('MARCHÉ UTILISÉ', '📊', c.cyan));
    out.push(
      ` ${c.dim(`[${p.citation}]`)} ${c.bold(pct(p.probability))}  ${wrapText(p.question, 84, '').trim()}`,
    );
    const meta = [
      Number.isFinite(p.liquidity) ? `liquidité ${money(p.liquidity)}` : null,
      Number.isFinite(p.quote?.spread ?? p.spread) ? `spread ${pct(p.quote?.spread ?? p.spread)}` : null,
      p.endDate ? `échéance ${dateLabel(p.endDate)}` : null,
      `pertinence ${p.match?.score ?? 0}/100`,
    ]
      .filter(Boolean)
      .join(' · ');
    out.push(c.dim(`      ${meta}`));
    out.push(c.dim(`      ${p.url}`));
  }

  // --- Lecture factuelle ---
  if (brief.facts.length) {
    out.push(section('CE QUE DIT LE MARCHÉ', '🔍', c.cyan));
    for (const fact of brief.facts) out.push(wrapText(fact, 92, ' • '));
  }

  // --- Analyse séparée (uniquement si un marché a été retenu) ---
  if (brief.kind !== 'none') {
  out.push(section('RAISONNEMENT AU-DELÀ DU MARCHÉ', '🧠', c.magenta));
  if (brief.analysis) {
    for (const line of brief.analysis.split('\n')) {
      if (/^#{1,4}\s/.test(line)) out.push(`\n ${c.bold(line.replace(/^#{1,4}\s*/, ''))}`);
      else if (line.trim()) out.push(wrapText(line.trim(), 92, ' '));
    }
  } else {
    out.push(
      wrapText(
        'Aucun modèle de langage configuré : aucun raisonnement n\'est ajouté, la réponse ci-dessus est une ' +
          'lecture stricte des prix. Ajoutez LLM_API_KEY dans .env pour obtenir une analyse.',
        92,
        ' ',
      ),
    );
  }
  }

  // --- Critères de résolution ---
  const ruleSource = brief.kind === 'none' ? '' : p?.rulesSnippet || (brief.field?.leader?.rulesSnippet ?? '');
  if (ruleSource) {
    out.push(section('CRITÈRES DE RÉSOLUTION', '📋', c.cyan));
    out.push(wrapText(`${p?.citation ? `[${p.citation}] ` : ''}${truncate(ruleSource, 420)}`, 92, ' '));
    if (p?.resolutionSource) out.push(c.dim(` source déclarée : ${p.resolutionSource}`));
  }

  // --- Sources (aucune citation quand on refuse : rien à citer) ---
  if (brief.sources.length) {
    out.push(section('SOURCES', '🔗', c.cyan));
    for (const source of brief.sources) {
      out.push(` ${c.dim(`[${source.ref}]`)} ${truncate(source.label, 60)} ${c.dim(`— ${pct(source.probability)}`)}`);
      if (source.url) out.push(c.dim(`      ${source.url}`));
    }
  }

  // --- Limites ---
  out.push(section('LIMITES', '⚠️ ', c.yellow));
  for (const caveat of brief.caveats) out.push(wrapText(caveat, 92, ' • '));

  // --- Pied ---
  const stats = brief.stats || {};
  const parts = [
    `Gamma + CLOB · ${new Date(brief.generatedAt).toLocaleString('fr-FR')}`,
    stats.usableCandidates ? `${stats.usableCandidates} marchés candidats` : null,
    stats.elapsedMs ? `${(stats.elapsedMs / 1000).toFixed(1)} s` : null,
    `analyse : ${brief.mode === 'llm' ? brief.llm : 'déterministe'}`,
  ].filter(Boolean);
  out.push(`\n${c.dim(RULE)}`);
  out.push(c.dim(parts.join(' · ')));
  return `${out.join('\n')}\n`;
}
