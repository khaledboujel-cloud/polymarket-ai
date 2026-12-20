/**
 * Registre append-only : chaînage SHA-256, détection d'altération, ajouts
 * sérialisés (même processus et processus concurrents), écriture atomique et
 * réparation par quarantaine sans blanchir les données non vérifiées.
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
    category: { slug: 'politique', label: 'Politique' },
    marketProbability: 0.4,
    aiProbability: 0.62,
    confidence: 0.7,
    confidenceReported: true,
    rationale: 'Les sondages récents pointent vers une issue favorable.',
    factors: ['Sondages', 'Historique'],
    sources: [{ title: 'Article', url: 'https://example.com/a', source: 'Exemple', publishedAt: null }],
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
    if (Date.now() - started > timeoutMs) throw new Error('fichier témoin non créé à temps');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readLines(file) {
  return readFileSync(file, 'utf8').trim().split('\n');
}

test('un registre absent est valide et vide', () => {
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

test('les prédictions et résolutions s’enchaînent par empreintes', () => {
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

test('l’empreinte ne dépend pas de l’ordre des clés', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(hashEntry('abc', { x: 1, y: 2 }), hashEntry('abc', { y: 2, x: 1 }));
  assert.notEqual(hashEntry('abc', { x: 1 }), hashEntry('abd', { x: 1 }));
});

test('modifier une prédiction passée est détecté puis récupéré sans réintégrer l’entrée altérée', () => {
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
    assert.match(before.integrity.reason, /empreinte|chaînage/);
    assert.equal(before.entries.length, 0, 'aucune entrée non vérifiée n’est retournée');
    assert.equal(before.integrity.totalLines, 2);

    // L'ajout suivant n'est plus bloqué : il met l'original en quarantaine,
    // scelle une entrée de réparation et repart du dernier maillon vérifié.
    const appended = appendPrediction(draft({ marketId: 'm3' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.entries.length, 2, 'entrée de réparation + nouvelle prédiction');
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
    assert.ok(existsSync(quarantinePath), 'la copie fautive est conservée');
    assert.equal(readFileSync(quarantinePath, 'utf8'), tamperedRaw);
    assert.match(recovery.quarantineFile, /^ledger\.jsonl\.corrupt-/);

    // La preuve reste vérifiable après réparation : toute nouvelle altération
    // de la chaîne réparée est encore détectée.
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

test('seul le préfixe intègre avant l’altération est conservé', () => {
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

    // La réparation conserve m1 (vérifiée) et écarte m2/m3 (non vérifiées).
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

test('une ligne finale tronquée est détectée puis écartée à la réparation', () => {
  const { dir, file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm1' }), { file });
    appendPrediction(draft({ marketId: 'm2' }), { file });
    const partial = '{"type":"prediction","marketId":"m-partial';
    writeFileSync(file, `${readFileSync(file, 'utf8')}${partial}`);

    const broken = readLedger(file);
    assert.equal(broken.integrity.valid, false);
    assert.equal(broken.integrity.brokenAt, 2);
    assert.match(broken.integrity.reason, /illisible/);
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

test('les entrées invalides sont refusées avant écriture', () => {
  const { file, cleanup } = tempLedger();
  try {
    assert.throws(() => appendPrediction(draft({ aiProbability: 1.4 }), { file }), /aiProbability/);
    assert.throws(() => appendPrediction(draft({ marketProbability: -0.1 }), { file }), /marketProbability/);
    assert.throws(() => appendPrediction(draft({ confidence: 2 }), { file }), /confidence/);
    assert.throws(() => appendPrediction(draft({ marketEndDate: null }), { file }), /date de résolution/);
    assert.throws(() => appendResolution({ marketId: 'm1', outcome: 2 }, { file }), /issue de résolution/i);
    assert.throws(() => appendResolution({ outcome: 1 }, { file }), /sans marché/i);
    assert.equal(existsSync(file), false, 'aucun fichier créé par des entrées refusées');
  } finally {
    cleanup();
  }
});

test('des ajouts parallèles dans un même processus restent chaînés', async () => {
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
      'aucun verrou ni fichier temporaire ne subsiste',
    );
  } finally {
    cleanup();
  }
});

test('des processus concurrents sérialisent leurs ajouts sans casser la chaîne', async () => {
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
          rationale: 'test de concurrence',
        }, { file });
      }
    `;
    const count = 20;
    const prefixes = ['A', 'B', 'C'];
    const runs = prefixes.map((prefix) =>
      spawnNode(script, { PM_LEDGER_FILE: file, PM_LEDGER_PREFIX: prefix, PM_LEDGER_COUNT: String(count) }),
    );

    // Des lecteurs simultanés ne doivent jamais voir de fichier partiel :
    // chaque lecture voit l'ancien ou le nouveau registre, toujours complet.
    let reading = true;
    let lastSeen = 0;
    const readViolations = [];
    const reader = (async () => {
      while (reading) {
        const snapshot = readLedger(file);
        if (!snapshot.integrity.valid) readViolations.push(snapshot.integrity.reason);
        if (snapshot.entries.length < lastSeen) readViolations.push('registre régressif');
        lastSeen = snapshot.entries.length;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();

    const results = await Promise.all(runs.map((run) => run.closed));
    reading = false;
    await reader;
    assert.deepEqual(readViolations, [], 'aucune lecture partielle pendant les écritures');
    for (const result of results) {
      assert.equal(result.code, 0, `processus enfant en échec : ${result.stderr}`);
    }

    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0, 'la sérialisation a évité toute rupture de chaîne');
    assert.equal(ledger.entries.length, prefixes.length * count);
    assert.equal(ledger.predictions.length, prefixes.length * count);
    assert.equal(new Set(ledger.predictions.map((p) => p.marketId)).size, prefixes.length * count);
    for (let i = 1; i < ledger.entries.length; i += 1) {
      assert.equal(ledger.entries[i].prevHash, ledger.entries[i - 1].hash);
    }
    assert.deepEqual(readdirSync(dir).sort(), ['ledger.jsonl'], 'verrous et fichiers temporaires nettoyés');
  } finally {
    cleanup();
  }
});

test('un écrivain tué pendant qu’il tient le verrou ne bloque pas les ajouts suivants', async () => {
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
    assert.ok(existsSync(lockPath), 'le verrou est bien détenu par le processus enfant');
    child.kill('SIGKILL');
    await closed;
    assert.ok(existsSync(lockPath), 'le verrou du processus tué reste sur disque');

    const p = appendPrediction(draft({ marketId: 'm1' }), { file });
    const ledger = readLedger(file);
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 0);
    assert.deepEqual(ledger.predictions.map((x) => x.marketId), ['m0', 'm1']);
    assert.equal(p.prevHash, ledger.entries[0].hash);
    assert.equal(existsSync(lockPath), false, 'le verrou périmé (PID mort) a été repris');
  } finally {
    cleanup();
  }
});

test('un écrivain tué en plein ajout laisse un registre intègre et repris', async () => {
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
    assert.equal(afterKill.integrity.valid, true, 'aucune ligne partielle n’a atteint le registre');
    assert.equal(afterKill.integrity.recoveries, 0);
    assert.ok(afterKill.predictions.length >= 2);
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.endsWith('\n'));
    for (const line of raw.trim().split('\n')) JSON.parse(line);

    // Un fichier temporaire orphelin (écrivain tué avant renommage) ne gêne rien.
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

test('un verrou périmé sans métadonnées est repris, un verrou actif fait échouer proprement', () => {
  const { file, cleanup } = tempLedger();
  try {
    appendPrediction(draft({ marketId: 'm0' }), { file });
    const lockPath = `${file}.lock`;

    // Verrou vide laissé par un processus tué entre création et écriture.
    writeFileSync(lockPath, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    appendPrediction(draft({ marketId: 'm1' }), { file });
    assert.equal(existsSync(lockPath), false);
    assert.equal(readLedger(file).predictions.length, 2);

    // Verrou détenu par un processus vivant : attente bornée puis erreur claire.
    writeFileSync(
      lockPath,
      JSON.stringify({ token: 'autre', pid: process.pid, host: hostname(), acquiredAt: new Date().toISOString() }),
    );
    assert.throws(
      () => appendPrediction(draft({ marketId: 'm2' }), { file, lockTimeoutMs: 80, staleLockMs: 60_000 }),
      (err) => err.code === 'LEDGER_LOCK_TIMEOUT' && /verrouillé/.test(err.message),
    );
    assert.equal(readLedger(file).predictions.length, 2, 'aucun ajout pendant le verrouillage');
    rmSync(lockPath, { force: true });
    appendPrediction(draft({ marketId: 'm3' }), { file });
    assert.equal(readLedger(file).predictions.length, 3);
  } finally {
    cleanup();
  }
});

test('un ajout réentrant dans le même processus est refusé et le verrou est libéré', () => {
  const { file, cleanup } = tempLedger();
  try {
    withLedgerLock(file, () => {
      assert.throws(() => appendPrediction(draft(), { file }), /déjà en cours dans ce processus/);
    });
    assert.equal(existsSync(`${file}.lock`), false);
    assert.throws(
      () =>
        withLedgerLock(file, () => {
          throw new Error('échec simulé');
        }),
      /échec simulé/,
    );
    assert.equal(existsSync(`${file}.lock`), false, 'le verrou est libéré même si le callback échoue');
    appendPrediction(draft(), { file });
    assert.equal(readLedger(file).integrity.valid, true);
  } finally {
    cleanup();
  }
});

test('appendEntry direct reste chaîné et horodaté', () => {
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
