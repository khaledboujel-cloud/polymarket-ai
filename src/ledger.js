/**
 * Public prediction ledger — append-only and hash-chained.
 *
 * Each line of data/ledger.jsonl contains an entry (prediction, observed
 * resolution or recovery) plus `prevHash` and `hash` (SHA-256 of the previous
 * entry + current entry). Any past modification breaks the chain: the History
 * page reports it and unverified entries are excluded from scores. No HTTP
 * route modifies or deletes the ledger.
 *
 * A single write path, `appendEntry`:
 *   - cross-process serialization via a lock file (`<ledger>.lock`), locks
 *     from a killed process being reclaimed (dead PID or exceeded age);
 *   - in-process serialization (a re-entrant append is refused);
 *   - atomic write: full content into a temporary file, fsync, then rename
 *     onto the ledger — a partial line can never reach the file.
 *
 * A tampered or truncated ledger is never silently repaired: the faulty file
 * is quarantined (`<ledger>.corrupt-<timestamp>`) and a `recovery` entry,
 * sealed into the chain, records the incident. Only the verified prefix before
 * the break is kept (or complete lines before a truncated final line);
 * unverified data remains excluded.
 *
 * A prediction is dated BEFORE the market's resolution; a resolution is a
 * distinct event, added later, referencing the same market.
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
const TORN_LINE_REASON = 'unreadable line (invalid JSON)';
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function ledgerFile(dir = dataDir()) {
  return path.join(dir, 'ledger.jsonl');
}

/** Short synchronous wait (lock, Windows rename). */
function sleepSync(ms) {
  const wait = Math.max(0, Math.trunc(ms));
  if (wait <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
}

/**
 * Rename with retries: on Windows, a file being deleted or opened by a reader
 * can return EPERM/EACCES/EBUSY for a few ms. Returns false after retries are
 * exhausted without throwing the error.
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

/** Remove with retries; returns false if the file still resists. */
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

/** Stable JSON (sorted keys): the hash does not depend on key order. */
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
 * Verify raw ledger content and return the valid prefix.
 * `lines` keeps the exact text of non-empty lines so the prefix can be
 * rewritten identically during a repair.
 */
export function inspectLedger(raw) {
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
      integrity.reason = 'entry without hash';
      break;
    }
    const { hash, ...unsigned } = entry;
    if (entry.prevHash !== prev) {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = 'broken chain (unexpected prevHash)';
      break;
    }
    if (hashEntry(prev, unsigned) !== hash) {
      integrity.valid = false;
      integrity.brokenAt = i;
      integrity.reason = 'hash mismatch (modified entry)';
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
 * Coordinated read with writers: on Windows, an atomic rename fails if a
 * reader holds the file open. The shared lock guarantees no read happens
 * during replacement; if the lock cannot be acquired (read-only directory),
 * we read directly — rename always leaves either the complete old or new file.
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
 * Read and verify the ledger. Only the valid prefix of the chain is returned
 * in `entries`; `integrity` describes the full state of the file.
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
/* Inter-process lock                                                  */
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
    // Lock disappeared (released) or unreadable: caller retries.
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
 * A lock is stale if its owner is dead (same host) or if its age exceeds the
 * threshold. A lock without metadata (writer killed between creation and
 * writing owner info) is reclaimed after a short delay.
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
  // Owner from another host: only age decides.
  return ageMs > staleLockMs;
}

/**
 * Remove a stale lock without ever deleting a fresh lock that appeared in the
 * meantime: the file is atomically moved after checking its content, then
 * deleted.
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
  // The moved file must be exactly the observed one: if a fresh lock was
  // created in the meantime, put it back instead of breaking it.
  const moved = readLockSnapshot(trash);
  if (observed && moved && moved.raw !== observed.raw) {
    if (!existsSync(lockPath)) {
      try {
        if (renameWithRetry(trash, lockPath)) return false;
      } catch {
        /* fall through to cleanup below */
      }
    }
    removeWithRetry(trash);
    return false;
  }
  removeWithRetry(trash);
  return true;
}

/**
 * Acquire the ledger lock. Returns an idempotent release function that only
 * removes the lock it itself placed.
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
      `Ledger locked by another writer${holder}: append aborted after ${lockTimeoutMs} ms.`,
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
      // EEXIST = lock held; EPERM/EACCES/EBUSY can occur on Windows right
      // after the owner deletes the lock.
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
          /* descriptor already closed */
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
          // Last resort if deletion remains impossible: mark the lock as
          // released so the next writer can reclaim it.
          try {
            writeFileSync(
              lockPath,
              JSON.stringify({ token, released: true, pid: process.pid, host: HOSTNAME }),
              'utf8',
            );
          } catch {
            /* lock will be reclaimed by age or dead PID */
          }
        } catch {
          /* lock already released or replaced */
        }
      };
    }

    const snapshot = readLockSnapshot(lockPath);
    if (!snapshot) {
      // Lock released in the meantime, or being deleted (Windows).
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

/** Locks held by this process (one operation at a time per ledger). */
const inProcessLocks = new Set();

/**
 * Run `fn` while holding the ledger lock. Refuses a re-entrant call in the
 * same process. Single serialization point for every write.
 */
export function withLedgerLock(file, fn, options = {}) {
  const target = path.resolve(file);
  if (inProcessLocks.has(target)) {
    throw new Error('Ledger append already in progress in this process: concurrent operations refused.');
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
/* Atomic write and quarantine                                         */
/* ------------------------------------------------------------------ */

function fsyncQuiet(fd) {
  try {
    fsyncSync(fd);
  } catch (err) {
    if (err.code !== 'EINVAL' && err.code !== 'ENOTSUP') throw err;
  }
}

/** Replace `file` with `content` without ever exposing a partial file. */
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
      throw new Error('Atomic replacement of ledger failed (file locked).');
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* descriptor already closed */
      }
    }
    removeWithRetry(tmp);
    throw err;
  }
}

/**
 * Copy the faulty ledger to `<ledger>.corrupt-<timestamp>` before any repair:
 * evidence of tampering is kept intact.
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
        /* descriptor already closed */
      }
      try {
        rmSync(target, { force: true });
      } catch {
        /* partial copy already removed */
      }
      throw err;
    }
  }
  throw new Error('Quarantine failed: too many copies for this timestamp.');
}

/* ------------------------------------------------------------------ */
/* Append                                                              */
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
      `Ledger automatically repaired: ${integrity.reason} at line ${integrity.brokenAt + 1}. ` +
      `${droppedLines} unverified line(s) excluded, original kept in ${quarantine.name}.`,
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
 * Append an entry to the end of the ledger, chained to the previous one.
 *
 * The whole operation (read, verify, possible repair, write) runs under lock.
 * If the ledger is tampered or truncated, the faulty file is quarantined, a
 * `recovery` entry is sealed into the chain and only entries verified before
 * the break are kept: the append is never permanently blocked, without ever
 * whitewashing unverified data.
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
    throw new Error(`Invalid ${name} field: ${value}`);
  }
}

export function buildPredictionEntry(draft, now = new Date()) {
  requireNumber(draft.marketProbability, 'marketProbability', [0, 1]);
  requireNumber(draft.aiProbability, 'aiProbability', [0, 1]);
  requireNumber(draft.confidence, 'confidence', [0, 1]);
  if (!draft.marketId || !draft.question) throw new Error('Incomplete prediction: missing market.');
  if (!draft.marketEndDate || !Number.isFinite(Date.parse(draft.marketEndDate))) {
    throw new Error('Prediction refused: market resolution date missing.');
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
  const nowDate = now instanceof Date ? now : new Date(now);
  return { ...entry, id: randomUUID(), createdAt: entry.createdAt || nowDate.toISOString() };
}

export function appendPrediction(draft, options = {}) {
  return appendEntry(buildPredictionEntry(draft, options.now || new Date()), options);
}

export function buildResolutionEntry(draft, now = new Date()) {
  if (!draft.marketId) throw new Error('Resolution without market.');
  if (draft.outcome !== 0 && draft.outcome !== 1) throw new Error('Invalid resolution outcome.');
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
  const nowDate = now instanceof Date ? now : new Date(now);
  return { ...entry, id: randomUUID(), createdAt: entry.createdAt || nowDate.toISOString() };
}

export function appendResolution(draft, options = {}) {
  return appendEntry(buildResolutionEntry(draft, options.now || new Date()), options);
}
