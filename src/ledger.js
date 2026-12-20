/**
 * Registre public des prédictions — append-only et chaîné par empreintes.
 *
 * Chaque ligne de data/ledger.jsonl contient une entrée (prédiction, résolution
 * observée ou réparation) plus `prevHash` et `hash` (SHA-256 de l'entrée
 * précédente + entrée courante). Toute modification passée brise la chaîne :
 * la page Historique le signale et les entrées non vérifiées sont exclues
 * des scores. Aucune route HTTP ne modifie ni ne supprime le registre.
 *
 * Un seul chemin d'écriture, `appendEntry` :
 *   - sérialisation entre processus par un fichier de verrou (`<registre>.lock`),
 *     les verrous d'un processus tué étant repris (PID mort ou âge dépassé) ;
 *   - sérialisation dans le processus (un ajout réentrant est refusé) ;
 *   - écriture atomique : contenu complet dans un fichier temporaire, fsync,
 *     puis renommage sur le registre — une ligne partielle ne peut jamais
 *     atteindre le fichier.
 *
 * Un registre altéré ou tronqué n'est jamais réparé en silence : le fichier
 * fautif est mis en quarantaine (`<registre>.corrupt-<horodatage>`) et une
 * entrée `recovery`, scellée dans la chaîne, consigne l'incident. Seul le
 * préfixe vérifié avant la rupture est conservé (ou les lignes complètes avant
 * une ligne finale tronquée) ; les données non vérifiées restent exclues.
 *
 * Une prédiction est datée AVANT la résolution du marché ; une résolution
 * est un événement distinct, ajouté plus tard, qui référence le même marché.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { dataDir } from './config.js';

export const GENESIS_HASH = '0'.repeat(64);

const HOSTNAME = hostname();
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 40;
const EMPTY_LOCK_STALE_MS = 2_000;
const DEFAULT_LOCK_TIMEOUT_MS = 20_000;
const DEFAULT_STALE_LOCK_MS = 60_000;
const READ_LOCK_TIMEOUT_MS = 2_000;
const READ_TRANSIENT_OPEN_LIMIT = 3;
const TORN_LINE_REASON = 'ligne illisible (JSON invalide)';
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function ledgerFile(dir = dataDir()) {
  return path.join(dir, 'ledger.jsonl');
}

/** Attente synchrone courte (verrou, renommage Windows). */
function sleepSync(ms) {
  const wait = Math.max(0, Math.trunc(ms));
  if (wait <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
}

/**
 * Renommage avec reprises : sous Windows, un fichier en cours de suppression
 * ou ouvert par un lecteur peut renvoyer EPERM/EACCES/EBUSY quelques ms.
 * Retourne false après épuisement des reprises sans lever l'erreur.
 */
function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      renameSync(from, to);
      return true;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err.code)) throw err;
      sleepSync(5 + attempt * 4);
    }
  }
  return false;
}

/** Suppression avec reprises ; retourne false si le fichier résiste encore. */
function removeWithRetry(file) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      rmSync(file, { force: true });
      return true;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err.code)) return false;
      sleepSync(5 + attempt * 4);
    }
  }
  return false;
}

/** JSON stable (clés triées) : l'empreinte ne dépend pas de l'ordre des clés. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function hashEntry(prevHash, entryWithoutHash) {
  return createHash('sha256').update(`${prevHash}\n${stableStringify(entryWithoutHash)}`).digest('hex');
}

/**
 * Vérifie un contenu brut de registre et retourne le préfixe valide.
 * `lines` conserve le texte exact des lignes non vides pour pouvoir réécrire
 * le préfixe à l'identique lors d'une réparation.
 */
function inspectLedger(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  const integrity = {
    valid: true,
    verifiedEntries: 0,
    totalLines: lines.length,
    predictions: 0,
    resolutions: 0,
    recoveries: 0,
    brokenAt: null,
    reason: null,
    lastHash: GENESIS_HASH,
  };
  const entries = [];
  let prev = GENESIS_HASH;

  for (let i = 0; i < lines.length; i += 1) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = TORN_LINE_REASON;
      break;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.hash !== 'string') {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = 'entrée sans empreinte';
      break;
    }
    const { hash, ...unsigned } = entry;
    if (entry.prevHash !== prev) {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = 'chaînage rompu (prevHash inattendu)';
      break;
    }
    if (hashEntry(prev, unsigned) !== hash) {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = 'empreinte non conforme (entrée modifiée)';
      break;
    }
    entries.push(entry);
    prev = hash;
  }

  integrity.verifiedEntries = entries.length;
  integrity.lastHash = prev;
  integrity.valid = integrity.valid && entries.length === lines.length;
  integrity.predictions = entries.filter((e) => e.type === 'prediction').length;
  integrity.resolutions = entries.filter((e) => e.type === 'resolution').length;
  integrity.recoveries = entries.filter((e) => e.type === 'recovery').length;

  return { lines, entries, integrity };
}

/**
 * Lecture coordonnée avec les écrivains : sous Windows, un renommage atomique
 * échoue si un lecteur tient le fichier ouvert. Le verrou partagé garantit
 * qu'aucune lecture n'a lieu pendant le remplacement ; si le verrou ne peut
 * pas être pris (répertoire en lecture seule), on lit directement — le
 * renommage laisse toujours l'ancien ou le nouveau fichier complet.
 */
function readLedgerRaw(target) {
  if (inProcessLocks.has(target)) {
    return existsSync(target) ? readFileSync(target, 'utf8') : null;
  }
  let release = null;
  try {
    release = acquireLedgerLock(target, {
      lockTimeoutMs: READ_LOCK_TIMEOUT_MS,
      transientOpenFailureLimit: READ_TRANSIENT_OPEN_LIMIT,
    });
  } catch {
    release = null;
  }
  try {
    return existsSync(target) ? readFileSync(target, 'utf8') : null;
  } finally {
    if (release) release();
  }
}

/**
 * Lit et vérifie le registre. Seul le préfixe valide de la chaîne est
 * retourné dans `entries` ; `integrity` décrit l'état complet du fichier.
 */
export function readLedger(file = ledgerFile()) {
  const target = path.resolve(file);
  if (!existsSync(target)) {
    const { integrity } = inspectLedger('');
    return { entries: [], integrity, predictions: [], resolutions: [], recoveries: [] };
  }
  const raw = readLedgerRaw(target);
  if (raw === null) {
    const { integrity } = inspectLedger('');
    return { entries: [], integrity, predictions: [], resolutions: [], recoveries: [] };
  }
  const { entries, integrity } = inspectLedger(raw);
  return {
    entries,
    integrity,
    predictions: entries.filter((e) => e.type === 'prediction'),
    resolutions: entries.filter((e) => e.type === 'resolution'),
    recoveries: entries.filter((e) => e.type === 'recovery'),
  };
}

/* ------------------------------------------------------------------ */
/* Verrou inter-processus                                              */
/* ------------------------------------------------------------------ */

function lockPathFor(file) {
  return `${file}.lock`;
}

function readLockSnapshot(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    let meta = null;
    try {
      meta = JSON.parse(raw);
    } catch {
      meta = null;
    }
    return { raw, meta };
  } catch {
    // Verrou disparu (libéré) ou illisible : l'appelant retente.
    return null;
  }
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Un verrou est périmé si son propriétaire est mort (même hôte) ou si son
 * âge dépasse le seuil. Un verrou sans métadonnées (écrivain tué entre la
 * création et l'écriture du propriétaire) est repris après un délai court.
 */
function lockIsStale(lockPath, snapshot, { staleLockMs, nowMs }) {
  let ageMs;
  try {
    ageMs = Math.max(0, nowMs - statSync(lockPath).mtimeMs);
  } catch {
    return false;
  }
  const meta = snapshot.meta;
  if (meta && typeof meta === 'object' && meta.released === true) return true;
  if (
    meta &&
    typeof meta === 'object' &&
    meta.host === HOSTNAME &&
    Number.isInteger(meta.pid)
  ) {
    if (!pidIsAlive(meta.pid)) return true;
    return ageMs > staleLockMs;
  }
  if (!meta || typeof meta !== 'object' || !Number.isInteger(meta.pid)) {
    return ageMs > EMPTY_LOCK_STALE_MS;
  }
  // Propriétaire d'un autre hôte : seul l'âge tranche.
  return ageMs > staleLockMs;
}

/**
 * Retire un verrou périmé sans jamais supprimer un verrou frais apparu
 * entre-temps : le fichier est déplacé atomiquement après vérification de son
 * contenu, puis effacé.
 */
function breakStaleLock(lockPath, observed) {
  const trash = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  const current = readLockSnapshot(lockPath);
  if (!current) return false;
  if (observed && observed.raw !== current.raw) return false;
  try {
    if (!renameWithRetry(lockPath, trash)) return false;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  // Le fichier déplacé doit être exactement celui observé : si un verrou frais
  // a été créé entre-temps, on le remet en place au lieu de le casser.
  const moved = readLockSnapshot(trash);
  if (observed && moved && moved.raw !== observed.raw) {
    if (!existsSync(lockPath)) {
      try {
        if (renameWithRetry(trash, lockPath)) return false;
      } catch {
        /* on retombe sur le nettoyage ci-dessous */
      }
    }
    removeWithRetry(trash);
    return false;
  }
  removeWithRetry(trash);
  return true;
}

/**
 * Acquiert le verrou du registre. Retourne une fonction de libération
 * idempotente qui ne supprime que le verrou qu'elle a elle-même posé.
 */
export function acquireLedgerLock(
  file,
  {
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs = DEFAULT_STALE_LOCK_MS,
    transientOpenFailureLimit = 25,
  } = {},
) {
  const target = path.resolve(file);
  mkdirSync(path.dirname(target), { recursive: true });
  const lockPath = lockPathFor(target);
  const token = randomUUID();
  const started = Date.now();
  let delay = LOCK_RETRY_MIN_MS;
  let transientOpenFailures = 0;

  const timeoutError = (snapshot) => {
    const holder = Number.isInteger(snapshot?.meta?.pid) ? ` (PID ${snapshot.meta.pid})` : '';
    const error = new Error(
      `Registre verrouillé par un autre écrivain${holder} : ajout abandonné après ${lockTimeoutMs} ms.`,
    );
    error.code = 'LEDGER_LOCK_TIMEOUT';
    return error;
  };
  const wait = (extraDelay = 0) => {
    const waitedMs = Date.now() - started;
    if (waitedMs >= lockTimeoutMs) return false;
    sleepSync(Math.min(Math.max(delay, extraDelay), Math.max(1, lockTimeoutMs - waitedMs)));
    delay = Math.min(LOCK_RETRY_MAX_MS, delay * 2);
    return true;
  };

  for (;;) {
    let fd = null;
    let openError = null;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err) {
      // EEXIST = verrou détenu ; EPERM/EACCES/EBUSY peuvent survenir sous
      // Windows juste après la suppression du verrou par son propriétaire.
      if (err.code !== 'EEXIST' && !TRANSIENT_FS_CODES.has(err.code)) throw err;
      openError = err;
      fd = null;
    }

    if (fd !== null) {
      try {
        writeFileSync(
          fd,
          JSON.stringify({ token, pid: process.pid, host: HOSTNAME, acquiredAt: new Date().toISOString() }),
          'utf8',
        );
        closeSync(fd);
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          /* descripteur déjà fermé */
        }
        removeWithRetry(lockPath);
        throw err;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const snapshot = readLockSnapshot(lockPath);
          if (snapshot?.meta?.token !== token) return;
          if (removeWithRetry(lockPath)) return;
          // Dernier recours si la suppression reste impossible : marquer le
          // verrou comme libéré pour que le prochain écrivain puisse le reprendre.
          try {
            writeFileSync(
              lockPath,
              JSON.stringify({ token, released: true, pid: process.pid, host: HOSTNAME }),
              'utf8',
            );
          } catch {
            /* le verrou sera repris par âge ou PID mort */
          }
        } catch {
          /* verrou déjà libéré ou remplacé */
        }
      };
    }

    const snapshot = readLockSnapshot(lockPath);
    if (!snapshot) {
      // Verrou libéré entre-temps, ou en cours de suppression (Windows).
      if (openError && openError.code !== 'EEXIST') {
        transientOpenFailures += 1;
        if (transientOpenFailures >= transientOpenFailureLimit) throw openError;
      }
      if (!wait(openError && openError.code !== 'EEXIST' ? 5 : 0)) throw timeoutError(null);
      continue;
    }
    transientOpenFailures = 0;
    const nowMs = Date.now();
    if (lockIsStale(lockPath, snapshot, { staleLockMs, nowMs })) {
      if (breakStaleLock(lockPath, snapshot)) continue;
      if (!wait(2)) throw timeoutError(snapshot);
      continue;
    }
    if (nowMs - started >= lockTimeoutMs) throw timeoutError(snapshot);
    if (!wait()) throw timeoutError(snapshot);
  }
}

/** Verrous détenus par ce processus (une seule opération à la fois par registre). */
const inProcessLocks = new Set();

/**
 * Exécute `fn` en détenant le verrou du registre. Refuse un appel réentrant
 * dans le même processus. Point de sérialisation unique de toute écriture.
 */
export function withLedgerLock(file, fn, options = {}) {
  const target = path.resolve(file);
  if (inProcessLocks.has(target)) {
    throw new Error('Ajout au registre déjà en cours dans ce processus : opérations concurrentes refusées.');
  }
  inProcessLocks.add(target);
  let release = null;
  try {
    release = acquireLedgerLock(target, options);
    return fn();
  } finally {
    try {
      if (release) release();
    } finally {
      inProcessLocks.delete(target);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Écriture atomique et quarantaine                                    */
/* ------------------------------------------------------------------ */

function fsyncQuiet(fd) {
  try {
    fsyncSync(fd);
  } catch (err) {
    if (err.code !== 'EINVAL' && err.code !== 'ENOTSUP') throw err;
  }
}

/** Remplace `file` par `content` sans jamais exposer un fichier partiel. */
function writeFileAtomicSync(file, content) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx');
    writeFileSync(fd, content, 'utf8');
    fsyncQuiet(fd);
    closeSync(fd);
    fd = null;
    if (!renameWithRetry(tmp, file)) {
      throw new Error('Remplacement atomique du registre impossible (fichier verrouillé).');
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* descripteur déjà fermé */
      }
    }
    removeWithRetry(tmp);
    throw err;
  }
}

/**
 * Copie le registre fautif dans `<registre>.corrupt-<horodatage>` avant toute
 * réparation : la preuve de l'altération est conservée intacte.
 */
function quarantineLedger(file, raw, now) {
  const bytes = Buffer.from(raw, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const dir = path.dirname(file);
  const base = path.basename(file);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');

  for (let n = 0; n < 1000; n += 1) {
    const name = `${base}.corrupt-${stamp}${n === 0 ? '' : `-${n}`}`;
    const target = path.join(dir, name);
    let fd;
    try {
      fd = openSync(target, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      writeFileSync(fd, bytes);
      fsyncQuiet(fd);
      closeSync(fd);
      return { name, sha256 };
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* descripteur déjà fermé */
      }
      try {
        rmSync(target, { force: true });
      } catch {
        /* copie partielle déjà retirée */
      }
      throw err;
    }
  }
  throw new Error('Quarantaine impossible : trop de copies pour cet horodatage.');
}

/* ------------------------------------------------------------------ */
/* Ajout                                                               */
/* ------------------------------------------------------------------ */

function buildRecoveryEntry({ integrity, entries, lines, quarantine, nowDate }) {
  const isTornTail =
    integrity.verifiedEntries === lines.length - 1 &&
    integrity.brokenAt === lines.length - 1 &&
    integrity.reason === TORN_LINE_REASON;
  const droppedLines = lines.length - entries.length;
  const unsigned = {
    type: 'recovery',
    id: randomUUID(),
    createdAt: nowDate.toISOString(),
    prevHash: integrity.lastHash,
    kind: isTornTail ? 'torn-tail' : 'broken-chain',
    reason:
      `Registre réparé automatiquement : ${integrity.reason} à la ligne ${integrity.brokenAt + 1}. ` +
      `${droppedLines} ligne(s) non vérifiée(s) exclue(s), original conservé dans ${quarantine.name}.`,
    brokenAt: integrity.brokenAt,
    brokenReason: integrity.reason,
    verifiedEntriesKept: entries.length,
    droppedLines,
    quarantineFile: quarantine.name,
    quarantineSha256: quarantine.sha256,
  };
  return { ...unsigned, hash: hashEntry(unsigned.prevHash, unsigned) };
}

/**
 * Ajoute une entrée à la fin du registre, chaînée à la précédente.
 *
 * Toute l'opération (lecture, vérification, réparation éventuelle, écriture)
 * se déroule sous verrou. Si le registre est altéré ou tronqué, le fichier
 * fautif est mis en quarantaine, une entrée `recovery` est scellée dans la
 * chaîne et seules les entrées vérifiées avant la rupture sont conservées :
 * l'ajout n'est plus jamais bloqué définitivement, sans jamais blanchir les
 * données non vérifiées.
 */
export function appendEntry(
  entry,
  { file = ledgerFile(), now = new Date(), lockTimeoutMs, staleLockMs } = {},
) {
  const target = path.resolve(file);
  const nowDate = now instanceof Date ? now : new Date(now);

  return withLedgerLock(
    target,
    () => {
      const raw = existsSync(target) ? readFileSync(target, 'utf8') : '';
      const { lines, entries, integrity } = inspectLedger(raw);
      let prefixLines;
      let prevHash;

      if (integrity.valid) {
        prefixLines = lines;
        prevHash = integrity.lastHash;
      } else {
        const quarantine = quarantineLedger(target, raw, nowDate);
        const recoveryEntry = buildRecoveryEntry({ integrity, entries, lines, quarantine, nowDate });
        prefixLines = [...lines.slice(0, entries.length), JSON.stringify(recoveryEntry)];
        prevHash = recoveryEntry.hash;
      }

      const unsigned = {
        ...entry,
        id: entry.id || randomUUID(),
        createdAt: entry.createdAt || nowDate.toISOString(),
        prevHash,
      };
      const full = { ...unsigned, hash: hashEntry(unsigned.prevHash, unsigned) };
      writeFileAtomicSync(target, `${[...prefixLines, JSON.stringify(full)].join('\n')}\n`);
      return full;
    },
    { lockTimeoutMs, staleLockMs },
  );
}

function requireNumber(value, name, [min, max]) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Champ ${name} invalide : ${value}`);
  }
}

export function appendPrediction(draft, options = {}) {
  requireNumber(draft.marketProbability, 'marketProbability', [0, 1]);
  requireNumber(draft.aiProbability, 'aiProbability', [0, 1]);
  requireNumber(draft.confidence, 'confidence', [0, 1]);
  if (!draft.marketId || !draft.question) throw new Error('Prédiction incomplète : marché manquant.');
  if (!draft.marketEndDate || !Number.isFinite(Date.parse(draft.marketEndDate))) {
    throw new Error('Prédiction refusée : date de résolution du marché absente.');
  }

  const entry = {
    type: 'prediction',
    createdAt: draft.createdAt || null,
    marketId: String(draft.marketId),
    marketSlug: draft.marketSlug || null,
    question: draft.question,
    outcomeLabel: draft.outcomeLabel || 'Yes',
    otherOutcomeLabel: draft.otherOutcomeLabel || 'No',
    isYesNo: draft.isYesNo !== false,
    category: draft.category || null,
    marketProbability: draft.marketProbability,
    aiProbability: draft.aiProbability,
    edge: Math.round((draft.aiProbability - draft.marketProbability) * 10_000) / 10_000,
    confidence: draft.confidence,
    confidenceReported: draft.confidenceReported !== false,
    rationale: draft.rationale || '',
    factors: Array.isArray(draft.factors) ? draft.factors : [],
    sources: Array.isArray(draft.sources) ? draft.sources : [],
    model: draft.model || null,
    research: draft.research || null,
    marketEndDate: draft.marketEndDate,
    snapshot: draft.snapshot || {},
  };
  return appendEntry(entry, options);
}

export function appendResolution(draft, options = {}) {
  if (!draft.marketId) throw new Error('Résolution sans marché.');
  if (draft.outcome !== 0 && draft.outcome !== 1) throw new Error('Issue de résolution invalide.');
  const entry = {
    type: 'resolution',
    createdAt: draft.createdAt || null,
    marketId: String(draft.marketId),
    marketSlug: draft.marketSlug || null,
    question: draft.question || '',
    outcomeIndex: draft.outcomeIndex ?? 0,
    outcome: draft.outcome,
    outcomeLabel: draft.outcomeLabel || null,
    observedPrice: draft.observedPrice ?? null,
    closedTime: draft.closedTime || null,
    source: draft.source || 'gamma',
    marketEndDate: draft.marketEndDate || null,
  };
  return appendEntry(entry, options);
}
