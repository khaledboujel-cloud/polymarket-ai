/**
 * Append-only ledger: SHA-256 chaining, tamper detection, serialized
 * appends (same process and concurrent processes), atomic writes and
 * quarantine repair without whitewashing unverified data.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  GENESIS_HASH,
  appendEntry,
  appendPrediction,
  appendResolution,
  hashEntry,
  ledgerFile,
  readLedger,
  stableStringify,
  withLedgerLock,
} from '../src/ledger.js';
import { scorePredictions } from '../src/scoring.js';

const LEDGER_MODULE_URL = new URL('../src/ledger.js', import.meta.url).href;

function tempLedger() {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-ledger-'));
  return { dir, file: ledgerFile(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function draft(overrides = {}) {
  return {
    marketId: 'm1',
    marketSlug: 'will-x-happen',
    question: 'Will X happen?',
    outcomeLabel: 'Yes',
    otherOutcomeLabel: 'No',
    isYesNo: true,
    category: { slug: 'politics', label: 'Politics' },
    marketProbability: 0.4,
    aiProbability: 0.62,
    confidence: 0.7,
    confidenceReported: true,
    rationale: 'Recent polls point to a favorable outcome.',
    factors: ['Polls', 'History'],
    sources: [{ title: 'Article', url: 'https://example.com/a', source: 'Example', publishedAt: null }],
    model: 'stub @ local',
    research: { provider: 'google', query: 'x', count: 1 },
    marketEndDate: '2027-01-01T00:00:00Z',
    createdAt: '2026-12-20T10:00:00.000Z',
    snapshot: { price: 0.4, outcomeIndex: 0 },
    ...overrides,
  };
}

function spawnNode(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const state = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk;
  });
  const closed = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout: state.stdout, stderr: state.stderr }));
  });
  return { child, closed, state };
}

async function waitForFile(marker, timeoutMs = 15_000) {
  const started = Date.now();
  while (!existsSync(marker)) {
    if (Date.now() - started > timeoutMs) throw new Error('witness file not created in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readLines(file) {
  return readFileSync(file, 'utf8').trim().split('\n');
}

test('a missing ledger is valid and empty', () => {
  const { file, cleanup } = tempLedger();
  try {
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 0);
    assert.equal(ledger.integrity.lastHash, GENESIS_HASH);
  } finally {
    cleanup();
  }
});

test('predictions and resolutions chain by hash', () => {
  const { file, cleanup } = tempLedger();
  try {
    const p = appendPrediction(draft(), { file });
    assert.equal(p.prevHash, GENESIS_HASH);
    assert.equal(p.edge, 0.22);
    assert.equal(p.type, 'prediction');
    assert.equal(p.hash, hashEntry(GENESIS_HASH, (({ hash, ...rest }) => rest)(p)));

    const r = appendResolution(
      {
        marketId: 'm1',
        marketSlug: 'will-x-happen',
        outcome: 1,
        outcomeLabel: 'Yes',
        observedPrice: 1,
        marketEndDate: '2027-01-01T00:00:00Z',
      },
      { file, now: new Date('2027-01-02T00:00:00Z') },
    );
    assert.equal(r.prevHash, p.hash);
    assert.equal(r.createdAt, '2027-01-02T00:00:00.000Z');

    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 2);
    assert.equal(ledger.predictions.length, 1);
    assert.equal(ledger.resolutions.length, 1);
    assert.equal(ledger.integrity.lastHash, r.hash);
    assert.equal(ledger.integrity.brokenAt, null);
  } finally {
    cleanup();
  }
});

test('the hash does not depend on key order', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(hashEntry('abc', { x: 1, y: 2 }), hashEntry('abc', { y: 2, x: 1 }));
  assert.notEqual(hashEntry('abc', { x: 1 }), hashEntry('abd', { x: 1 }));
});

test('editing a past prediction is detected then recovered without reinstating the tampered entry', () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm1' }), { file });
    appendPrediction(draft({ marketId: 'm2' }), { file });

    const lines = readLines(file);
    const tampered = JSON.parse(lines[0]);
    tampered.aiProbability = 0.99;
    tampered.edge = 0.59;
    lines[0] = JSON.stringify(tampered);
    writeFileSync(file, `${lines.join('\n')}\n`);
    const tamperedRaw = readFileSync(file, 'utf8');

    const before = readLedger(file);
    assert.equal(before.integrity.valid, false);
    assert.equal(before.integrity.brokenAt, 0);
    assert.match(before.integrity.reason, /hash|chain/);
    assert.equal(before.entries.length, 0, 'no unverified entry is returned');
    assert.equal(before.integrity.totalLines, 2);

    // The next append is no longer blocked: it quarantines the original,
    // seals a repair entry and restarts from the last verified link.
    const appended = appendPrediction(draft({ marketId: 'm3' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 2, 'repair entry + new prediction');
    assert.equal(ledger.integrity.recoveries, 1);
    assert.equal(ledger.integrity.brokenAt, null);

    const [recovery, last] = ledger.entries;
    assert.equal(recovery.type, 'recovery');
    assert.equal(recovery.kind, 'broken-chain');
    assert.equal(recovery.brokenAt, 0);
    assert.equal(recovery.verifiedEntriesKept, 0);
    assert.equal(recovery.droppedLines, 2);
    assert.equal(recovery.prevHash, GENESIS_HASH);
    assert.equal(last.id, appended.id);
    assert.equal(last.prevHash, recovery.hash);

    assert.equal(ledger.predictions.length, 1);
    assert.equal(ledger.predictions[0].marketId, 'm3');
    assert.equal(scorePredictions(ledger.predictions, ledger.resolutions).summary.total, 1);

    const quarantinePath = path.join(dir, recovery.quarantineFile);
    assert.ok(existsSync(quarantinePath), 'the faulty copy is kept');
    assert.equal(readFileSync(quarantinePath, 'utf8'), tamperedRaw);
    assert.match(recovery.quarantineFile, /^ledger\.jsonl\.corrupt-/);

    // Proof stays verifiable after repair: any new tampering
    // of the repaired chain is still detected.
    const repairedLines = readLines(file);
    repairedLines[1] = repairedLines[1].replace('"aiProbability":0.62', '"aiProbability":0.95');
    writeFileSync(file, `${repairedLines.join('\n')}\n`);
    const alteredAgain = readLedger(file);
    assert.equal(alteredAgain.integrity.valid, false);
    assert.equal(alteredAgain.integrity.brokenAt, 1);
  } finally {
    cleanup();
  }
});

test('only the intact prefix before tampering is kept', () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm1' }), { file });
    appendPrediction(draft({ marketId: 'm2' }), { file });
    appendPrediction(draft({ marketId: 'm3' }), { file });

    const lines = readLines(file);
    lines[1] = lines[1].replace('"confidence":0.7', '"confidence":0.99');
    writeFileSync(file, `${lines.join('\n')}\n`);

    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, false);
    assert.equal(ledger.integrity.brokenAt, 1);
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.integrity.verifiedEntries, 1);
    assert.equal(ledger.integrity.predictions, 1);

    // Repair keeps m1 (verified) and drops m2/m3 (unverified).
    appendPrediction(draft({ marketId: 'm4' }), { file });
    const repaired = readLedger(file);
    assert.equal(repaired.integrity.valid, true);
    assert.deepEqual(repaired.predictions.map((p) => p.marketId), ['m1', 'm4']);
    const recovery = repaired.entries[1];
    assert.equal(recovery.type, 'recovery');
    assert.equal(recovery.verifiedEntriesKept, 1);
    assert.equal(recovery.droppedLines, 2);
    assert.equal(repaired.recoveries.length, 1);
    assert.ok(existsSync(path.join(dir, recovery.quarantineFile)));
    assert.equal(scorePredictions(repaired.predictions, repaired.resolutions).summary.total, 2);
  } finally {
    cleanup();
  }
});

test('a truncated final line is detected then dropped on repair', () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm1' }), { file });
    appendPrediction(draft({ marketId: 'm2' }), { file });
    const partial = '{"type":"prediction","marketId":"m-partial';
    writeFileSync(file, `${readFileSync(file, 'utf8')}${partial}`);

    const broken = readLedger(file);
    assert.equal(broken.integrity.valid, false);
    assert.equal(broken.integrity.brokenAt, 2);
    assert.match(broken.integrity.reason, /unreadable/);
    assert.equal(broken.integrity.verifiedEntries, 2);
    assert.equal(broken.integrity.totalLines, 3);
    assert.equal(broken.entries.length, 2);

    appendPrediction(draft({ marketId: 'm3' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 4);
    assert.equal(ledger.integrity.recoveries, 1);
    assert.deepEqual(ledger.predictions.map((p) => p.marketId), ['m1', 'm2', 'm3']);

    const recovery = ledger.entries[2];
    assert.equal(recovery.type, 'recovery');
    assert.equal(recovery.kind, 'torn-tail');
    assert.equal(recovery.verifiedEntriesKept, 2);
    assert.equal(recovery.droppedLines, 1);
    assert.ok(readFileSync(path.join(dir, recovery.quarantineFile), 'utf8').endsWith(partial));
  } finally {
    cleanup();
  }
});

test('invalid entries are refused before writing', () => {
  const { file, cleanup } = tempLedger();
  try {
    assert.throws(() => appendPrediction(draft({ aiProbability: 1.4 }), { file }), /aiProbability/);
    assert.throws(() => appendPrediction(draft({ marketProbability: -0.1 }), { file }), /marketProbability/);
    assert.throws(() => appendPrediction(draft({ confidence: 2 }), { file }), /confidence/);
    assert.throws(() => appendPrediction(draft({ marketEndDate: null }), { file }), /resolution date/);
    assert.throws(() => appendResolution({ marketId: 'm1', outcome: 2 }, { file }), /resolution outcome/i);
    assert.throws(() => appendResolution({ outcome: 1 }, { file }), /without market/i);
    assert.equal(existsSync(file), false, 'no file created by refused entries');
  } finally {
    cleanup();
  }
});

test('parallel appends in the same process stay chained', async () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    const count = 40;
    const results = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        Promise.resolve().then(() => appendPrediction(draft({ marketId: `p-${i}` }), { file })),
      ),
    );
    assert.equal(new Set(results.map((r) => r.hash)).size, count);
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0);
    assert.equal(ledger.entries.length, count);
    assert.equal(ledger.predictions.length, count);
    assert.equal(new Set(ledger.predictions.map((p) => p.marketId)).size, count);
    assert.deepEqual(
      readdirSync(dir).sort(),
      ['ledger.jsonl'],
      'no lock or temporary file remains',
    );
  } finally {
    cleanup();
  }
});

test('concurrent processes serialize their appends without breaking the chain', async () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    const script = `
      import { appendPrediction } from ${JSON.stringify(LEDGER_MODULE_URL)};
      const file = process.env.PM_LEDGER_FILE;
      const prefix = process.env.PM_LEDGER_PREFIX;
      const count = Number(process.env.PM_LEDGER_COUNT);
      for (let i = 0; i < count; i += 1) {
        appendPrediction({
          marketId: prefix + '-' + i,
          marketSlug: 'process-' + prefix,
          question: 'Question ' + prefix + ' ' + i,
          marketProbability: 0.5,
          aiProbability: 0.6,
          confidence: 0.7,
          marketEndDate: '2027-01-01T00:00:00Z',
          rationale: 'concurrency test',
        }, { file });
      }
    `;
    const count = 20;
    const prefixes = ['A', 'B', 'C'];
    const runs = prefixes.map((prefix) =>
      spawnNode(script, { PM_LEDGER_FILE: file, PM_LEDGER_PREFIX: prefix, PM_LEDGER_COUNT: String(count) }),
    );

    // Simultaneous readers must never see a partial file:
    // each read sees the old or new ledger, always complete.
    let reading = true;
    let lastSeen = 0;
    const readViolations = [];
    const reader = (async () => {
      while (reading) {
        const snapshot = readLedger(file);
        if (!snapshot.integrity.valid) readViolations.push(snapshot.integrity.reason);
        if (snapshot.entries.length < lastSeen) readViolations.push('regressive ledger');
        lastSeen = snapshot.entries.length;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();

    const results = await Promise.all(runs.map((run) => run.closed));
    reading = false;
    await reader;
    assert.deepEqual(readViolations, [], 'no partial reads during writes');
    for (const result of results) {
      assert.equal(result.code, 0, `child process failed: ${result.stderr}`);
    }

    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0, 'serialization prevented any chain break');
    assert.equal(ledger.entries.length, prefixes.length * count);
    assert.equal(ledger.predictions.length, prefixes.length * count);
    assert.equal(new Set(ledger.predictions.map((p) => p.marketId)).size, prefixes.length * count);
    for (let i = 1; i < ledger.entries.length; i += 1) {
      assert.equal(ledger.entries[i].prevHash, ledger.entries[i - 1].hash);
    }
    assert.deepEqual(readdirSync(dir).sort(), ['ledger.jsonl'], 'locks and temporary files cleaned up');
  } finally {
    cleanup();
  }
});

test('a writer killed while holding the lock does not block following appends', async () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm0' }), { file });
    const ready = path.join(dir, 'lock-ready.flag');
    const lockPath = `${file}.lock`;
    const script = `
      import { writeFileSync } from 'node:fs';
      import { withLedgerLock } from ${JSON.stringify(LEDGER_MODULE_URL)};
      const file = process.env.PM_LEDGER_FILE;
      withLedgerLock(file, () => {
        writeFileSync(process.env.PM_READY_FILE, 'locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      });
    `;
    const { child, closed } = spawnNode(script, { PM_LEDGER_FILE: file, PM_READY_FILE: ready });
    await waitForFile(ready);
    assert.ok(existsSync(lockPath), 'the lock is indeed held by the child process');
    child.kill('SIGKILL');
    await closed;
    assert.ok(existsSync(lockPath), 'the killed process lock stays on disk');

    const p = appendPrediction(draft({ marketId: 'm1' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0);
    assert.deepEqual(ledger.predictions.map((x) => x.marketId), ['m0', 'm1']);
    assert.equal(p.prevHash, ledger.entries[0].hash);
    assert.equal(existsSync(lockPath), false, 'the stale lock (dead PID) was reclaimed');
  } finally {
    cleanup();
  }
});

test('a writer killed mid-append leaves an intact ledger that is reclaimed', async () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'seed' }), { file });
    const ready = path.join(dir, 'write-ready.flag');
    const script = `
      import { writeFileSync } from 'node:fs';
      import { appendPrediction } from ${JSON.stringify(LEDGER_MODULE_URL)};
      const file = process.env.PM_LEDGER_FILE;
      const append = (i) => appendPrediction({
        marketId: 'k-' + i,
        marketSlug: 'k',
        question: 'Question ' + i,
        marketProbability: 0.5,
        aiProbability: 0.6,
        confidence: 0.7,
        marketEndDate: '2027-01-01T00:00:00Z',
        rationale: 'test',
      }, { file });
      append(0);
      writeFileSync(process.env.PM_READY_FILE, 'active');
      for (let i = 1; i < 600; i += 1) append(i);
    `;
    const { child, closed } = spawnNode(script, { PM_LEDGER_FILE: file, PM_READY_FILE: ready });
    await waitForFile(ready);
    child.kill('SIGKILL');
    await closed;

    const afterKill = readLedger(file);
    assert.equal(afterKill.integrity.valid, true, 'no partial line reached the ledger');
    assert.equal(afterKill.integrity.recoveries, 0);
    assert.ok(afterKill.predictions.length >= 2);
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.endsWith('\n'));
    for (const line of raw.trim().split('\n')) JSON.parse(line);

    // An orphan temporary file (writer killed before rename) does not interfere.
    writeFileSync(`${file}.99999.orphan.tmp`, '{"type":"prediction","tronque');
    appendPrediction(draft({ marketId: 'final' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0);
    assert.equal(ledger.entries.length, afterKill.entries.length + 1);
    assert.equal(ledger.predictions.at(-1).marketId, 'final');
  } finally {
    cleanup();
  }
});

test('a stale lock without metadata is reclaimed, an active lock fails cleanly', () => {
  const { file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm0' }), { file });
    const lockPath = `${file}.lock`;

    // Empty lock left by a process killed between creation and write.
    writeFileSync(lockPath, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    appendPrediction(draft({ marketId: 'm1' }), { file });
    assert.equal(existsSync(lockPath), false);
    assert.equal(readLedger(file).predictions.length, 2);

    // Lock held by a living process: bounded wait then clear error.
    writeFileSync(
      lockPath,
      JSON.stringify({ token: 'autre', pid: process.pid, host: hostname(), acquiredAt: new Date().toISOString() }),
    );
    assert.throws(
      () => appendPrediction(draft({ marketId: 'm2' }), { file, lockTimeoutMs: 80, staleLockMs: 60_000 }),
      (err) => err.code === 'LEDGER_LOCK_TIMEOUT' && /locked/.test(err.message),
    );
    assert.equal(readLedger(file).predictions.length, 2, 'no append while locked');
    rmSync(lockPath, { force: true });
    appendPrediction(draft({ marketId: 'm3' }), { file });
    assert.equal(readLedger(file).predictions.length, 3);
  } finally {
    cleanup();
  }
});

test('a re-entrant append in the same process is refused and the lock is released', () => {
  const { file, cleanup } = tempLedger();
  try {
    withLedgerLock(file, () => {
      assert.throws(() => appendPrediction(draft(), { file }), /already in progress in this process/);
    });
    assert.equal(existsSync(`${file}.lock`), false);
    assert.throws(
      () =>
        withLedgerLock(file, () => {
          throw new Error('simulated failure');
        }),
      /simulated failure/,
    );
    assert.equal(existsSync(`${file}.lock`), false, 'the lock is released even if the callback fails');
    appendPrediction(draft(), { file });
    assert.equal(readLedger(file).integrity.valid, true);
  } finally {
    cleanup();
  }
});

test('direct appendEntry stays chained and timestamped', () => {
  const { file, cleanup } = tempLedger();
  try {
    const first = appendEntry({ type: 'note', text: 'a' }, { file, now: new Date('2026-12-20T12:00:00Z') });
    const second = appendEntry({ type: 'note', text: 'b' }, { file });
    assert.equal(first.createdAt, '2026-12-20T12:00:00.000Z');
    assert.equal(second.prevHash, first.hash);
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 2);
  } finally {
    cleanup();
  }
});
