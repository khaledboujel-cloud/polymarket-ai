/**
 * Web surface: the page and its assets, then invalid input refusals.
 * No test here calls Polymarket: invalid requests stop before that.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createServer } from '../src/server.js';

async function withServer(run) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function post(base, body, headers = { 'content-type': 'application/json' }) {
  return fetch(`${base}/api/ask`, { method: 'POST', headers, body });
}

test('the page and its assets are served with security headers', async () => {
  await withServer(async (base) => {
    // The legacy question-answering tool now lives under /ask.
    const page = await fetch(`${base}/ask`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html; charset=utf-8/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);

    const html = await page.text();
    assert.match(html, /Ask a prediction question/);
    assert.match(html, /id="ask"/);
    assert.match(html, /id="loading"/);
    assert.match(html, /id="error"/);
    assert.match(html, /id="result"/);
    assert.match(html, /maxlength="500"/, 'the limit comes from MAX_QUESTION, not the HTML');

    const css = await fetch(`${base}/ask/app.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const js = await fetch(`${base}/ask/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
  });
});

test('an oversized body receives a readable 413 and the server stays up', async () => {
  await withServer(async (base) => {
    const big = await post(base, JSON.stringify({ question: 'a'.repeat(20_000) }));
    assert.equal(big.status, 413);
    const body = await big.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /too large/i);

    // The connection is not silently cut: the page still answers.
    const after = await fetch(`${base}/ask`);
    assert.equal(after.status, 200);
  });
});

test('invalid input is refused before any network call', async () => {
  await withServer(async (base) => {
    const empty = await post(base, JSON.stringify({ question: '   ' }));
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).ok, false);

    const badJson = await post(base, '{');
    assert.equal(badJson.status, 400);

    const long = await post(base, JSON.stringify({ question: 'a'.repeat(501) }));
    assert.equal(long.status, 400);

    const wrongMethod = await fetch(`${base}/api/ask`);
    assert.equal(wrongMethod.status, 405);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
  });
});
