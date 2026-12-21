/**
 * HTTP transport: the URL scheme and port must be respected (a local model
 * on :11434 or :1234), without changing anything for remote hosts (HTTPS,
 * 443, SNI = hostname).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { endpointFor, postJson } from '../src/http.js';

test('remote hosts keep HTTPS, port 443 and their SNI', () => {
  assert.deepEqual(endpointFor('https://api.openai.com/v1/chat/completions'), {
    secure: true,
    host: 'api.openai.com',
    port: 443,
    servername: 'api.openai.com',
  });
  assert.deepEqual(endpointFor('https://gamma-api.polymarket.com/markets'), {
    secure: true,
    host: 'gamma-api.polymarket.com',
    port: 443,
    servername: 'gamma-api.polymarket.com',
  });
  assert.equal(endpointFor('https://api.openai.com:8443/v1').port, 8443);
});

test('an explicit local URL keeps its scheme and port', () => {
  assert.deepEqual(endpointFor('http://127.0.0.1:11434/v1'), {
    secure: false,
    host: '127.0.0.1',
    port: 11434,
    servername: undefined,
  });
  assert.deepEqual(endpointFor('http://localhost:1234/v1'), {
    secure: false,
    host: 'localhost',
    port: 1234,
    servername: undefined,
  });
  // An HTTPS IP must not send SNI (Node rejects it).
  assert.equal(endpointFor('https://1.2.3.4/v1').servername, undefined);
});

test('postJson reaches a plain local stub on a non-standard port', async () => {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: payload.model, auth: req.headers.authorization || null }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const data = await postJson(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      { model: 'stub-local' },
      { headers: { authorization: 'Bearer sk-test' } },
    );
    assert.deepEqual(data, { received: 'stub-local', auth: 'Bearer sk-test' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
