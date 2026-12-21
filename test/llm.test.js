/**
 * LLM client: OpenRouter fallback options (`models` chain, capped at 3
 * entries by the API) and reasoning cutoff are forwarded in the request
 * body, without ever affecting other providers by default.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { chat, llmConfig } from '../src/llm.js';

const ENV_KEYS = ['LLM_API_KEY', 'OPENAI_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'LLM_FALLBACK_MODELS', 'LLM_REASONING'];

async function withStub(env, run) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: ' {"probability": 50} ' } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.LLM_MODEL = 'stub-model';
  Object.assign(process.env, env);
  try {
    await run({ received });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

test('chat sends a minimal request when no OpenRouter option is set', async () => {
  await withStub({}, async ({ received }) => {
    const out = await chat({ system: 'sys', user: 'user', maxTokens: 321 });
    assert.equal(out, '{"probability": 50}');
    assert.equal(received.length, 1);
    const { payload, headers } = received[0];
    assert.deepEqual(payload, {
      model: 'stub-model',
      temperature: 0.2,
      max_tokens: 321,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    });
    assert.equal(headers.authorization, 'Bearer test-key');
  });
});

test('chat forwards the deduplicated OpenRouter fallback chain, capped at 3', async () => {
  await withStub(
    { LLM_MODEL: 'primary', LLM_FALLBACK_MODELS: ' fallback-a , primary, fallback-b, fallback-c , ' },
    async ({ received }) => {
      await chat({ system: 'sys', user: 'user' });
      const { payload } = received[0];
      assert.equal(payload.model, 'primary');
      assert.deepEqual(payload.models, ['primary', 'fallback-a', 'fallback-b']);
      assert.equal(payload.reasoning, undefined);
      assert.equal(llmConfig().fallbacks.length, 3);
    },
  );
});

test('LLM_REASONING=off disables reasoning in the request', async () => {
  await withStub({ LLM_REASONING: 'off' }, async ({ received }) => {
    assert.equal(llmConfig().reasoningOff, true);
    await chat({ system: 'sys', user: 'user' });
    assert.deepEqual(received[0].payload.reasoning, { enabled: false });
  });
  await withStub({ LLM_REASONING: 'high' }, async ({ received }) => {
    assert.equal(llmConfig().reasoningOff, false);
    await chat({ system: 'sys', user: 'user' });
    assert.equal(received[0].payload.reasoning, undefined);
  });
});
