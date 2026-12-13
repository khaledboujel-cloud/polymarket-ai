/**
 * Le contrat partagé CLI ⇄ web : un seul propriétaire pour .env, les défauts
 * et l'ordre du pipeline. Aucun test ici n'appelle Polymarket.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { DEFAULTS, askQuestion, loadDotEnv, resolveOptions } from '../src/engine.js';

function stubs({ fail = false } = {}) {
  const calls = { retrieve: [], compose: [], render: [] };
  const brief = { question: 'Q test', kind: 'none', headline: 'rien' };
  return {
    calls,
    deps: {
      retrieve: async (question, options) => {
        calls.retrieve.push({ question, options });
        if (fail) throw new Error('réseau coupé');
        return { query: question, markets: [] };
      },
      composeAnswer: async (result, options) => {
        calls.compose.push({ result, options });
        return brief;
      },
      renderBrief: (b, options) => {
        calls.render.push({ brief: b, options });
        return 'TEXTE';
      },
    },
  };
}

test('les défauts du produit sont posés une seule fois et passés au pipeline', async () => {
  assert.deepEqual(DEFAULTS, { top: 6, poolPages: 2, useLlm: true });

  const { calls, deps } = stubs();
  const out = await askQuestion('Qui gagne ?', { deps });

  assert.equal(calls.retrieve[0].options.top, 6);
  assert.equal(calls.retrieve[0].options.poolPages, 2);
  assert.equal(calls.compose[0].options.useLlm, true);
  assert.equal(out.text, 'TEXTE');
  assert.equal(out.question, 'Q test');
  assert.equal(out.kind, 'none');
});

test('les options du CLI traversent sans être redéfinies ailleurs', async () => {
  const { calls, deps } = stubs();
  await askQuestion('Q', { deps, top: '8', poolPages: '3', useLlm: false, color: true });

  assert.equal(calls.retrieve[0].options.top, 8);
  assert.equal(calls.retrieve[0].options.poolPages, 3);
  assert.equal(calls.compose[0].options.useLlm, false);
  assert.equal(calls.render[0].options.color, true);

  assert.deepEqual(resolveOptions({ top: 99, poolPages: 0 }), { top: 15, poolPages: 1, useLlm: true });
  assert.deepEqual(resolveOptions({ top: 'abc', poolPages: 'x' }), { top: 6, poolPages: 2, useLlm: true });
});

test('une erreur du pipeline remonte telle quelle à l’appelant', async () => {
  const { deps } = stubs({ fail: true });
  await assert.rejects(() => askQuestion('Q', { deps }), /réseau coupé/);
});

test('loadDotEnv lit un fichier sans écraser l’environnement existant', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-env-'));
  const file = path.join(dir, '.env');
  process.env.PM_TEST_KEEP = 'déjà-là';
  delete process.env.PM_TEST_NEW;
  try {
    writeFileSync(file, '# commentaire\nPM_TEST_NEW="valeur"\nPM_TEST_KEEP=écrasé\nligne-sans-égal\n');
    assert.equal(loadDotEnv(file), true);
    assert.equal(process.env.PM_TEST_NEW, 'valeur');
    assert.equal(process.env.PM_TEST_KEEP, 'déjà-là');
    assert.equal(loadDotEnv(path.join(dir, 'absent.env')), false);
  } finally {
    delete process.env.PM_TEST_NEW;
    delete process.env.PM_TEST_KEEP;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI et serveur passent par l’engine, sans réimporter le pipeline', () => {
  for (const entry of ['src/index.js', 'src/server.js']) {
    const source = readFileSync(new URL(`../${entry}`, import.meta.url), 'utf8');
    assert.match(source, /from '\.\/engine\.js'/, `${entry} doit importer l’engine`);
    assert.doesNotMatch(source, /from '\.\/(retrieve|answer|render)\.js'/, `${entry} ne doit pas refaire le pipeline`);
  }
});
