/**
 * Shared CLI ⇄ web contract: a single owner for .env, defaults and pipeline
 * order. No test here calls Polymarket.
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
  const brief = { question: 'Test Q', kind: 'none', headline: 'nothing' };
  return {
    calls,
    deps: {
      retrieve: async (question, options) => {
        calls.retrieve.push({ question, options });
        if (fail) throw new Error('network down');
        return { query: question, markets: [] };
      },
      composeAnswer: async (result, options) => {
        calls.compose.push({ result, options });
        return brief;
      },
      renderBrief: (b, options) => {
        calls.render.push({ brief: b, options });
        return 'TEXT';
      },
    },
  };
}

test('product defaults are set once and passed to the pipeline', async () => {
  assert.deepEqual(DEFAULTS, { top: 6, poolPages: 2, useLlm: true });

  const { calls, deps } = stubs();
  const out = await askQuestion('Who wins?', { deps });

  assert.equal(calls.retrieve[0].options.top, 6);
  assert.equal(calls.retrieve[0].options.poolPages, 2);
  assert.equal(calls.compose[0].options.useLlm, true);
  assert.equal(out.text, 'TEXT');
  assert.equal(out.question, 'Test Q');
  assert.equal(out.kind, 'none');
});

test('CLI options pass through without being redefined elsewhere', async () => {
  const { calls, deps } = stubs();
  await askQuestion('Q', { deps, top: '8', poolPages: '3', useLlm: false, color: true });

  assert.equal(calls.retrieve[0].options.top, 8);
  assert.equal(calls.retrieve[0].options.poolPages, 3);
  assert.equal(calls.compose[0].options.useLlm, false);
  assert.equal(calls.render[0].options.color, true);

  assert.deepEqual(resolveOptions({ top: 99, poolPages: 0 }), { top: 15, poolPages: 1, useLlm: true });
  assert.deepEqual(resolveOptions({ top: 'abc', poolPages: 'x' }), { top: 6, poolPages: 2, useLlm: true });
});

test('a pipeline error propagates as-is to the caller', async () => {
  const { deps } = stubs({ fail: true });
  await assert.rejects(() => askQuestion('Q', { deps }), /network down/);
});

test('loadDotEnv reads a file without overriding the existing environment', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-env-'));
  const file = path.join(dir, '.env');
  process.env.PM_TEST_KEEP = 'already-there';
  delete process.env.PM_TEST_NEW;
  try {
    writeFileSync(file, '# comment\nPM_TEST_NEW="value"\nPM_TEST_KEEP=overwritten\nline-without-equals\n');
    assert.equal(loadDotEnv(file), true);
    assert.equal(process.env.PM_TEST_NEW, 'value');
    assert.equal(process.env.PM_TEST_KEEP, 'already-there');
    assert.equal(loadDotEnv(path.join(dir, 'absent.env')), false);
  } finally {
    delete process.env.PM_TEST_NEW;
    delete process.env.PM_TEST_KEEP;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI and server go through the engine, without reimporting the pipeline', () => {
  for (const entry of ['src/index.js', 'src/server.js']) {
    const source = readFileSync(new URL(`../${entry}`, import.meta.url), 'utf8');
    assert.match(source, /from '\.\/engine\.js'/, `${entry} must import the engine`);
    assert.doesNotMatch(source, /from '\.\/(retrieve|answer|render)\.js'/, `${entry} must not redo the pipeline`);
  }
});
