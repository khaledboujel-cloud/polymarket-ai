/**
 * Surface web : la page et ses ressources, puis les refus d'entrée.
 * Aucun test ici n'appelle Polymarket : les requêtes invalides s'arrêtent avant.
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

test('la page et ses ressources sont servies avec les en-têtes de sûreté', async () => {
  await withServer(async (base) => {
    // L'outil questions-réponses historique vit désormais sous /demander.
    const page = await fetch(`${base}/demander`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html; charset=utf-8/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);

    const html = await page.text();
    assert.match(html, /Posez une question de prédiction/);
    assert.match(html, /id="ask"/);
    assert.match(html, /id="loading"/);
    assert.match(html, /id="error"/);
    assert.match(html, /id="result"/);
    assert.match(html, /maxlength="500"/, 'la limite vient de MAX_QUESTION, pas du HTML');

    const css = await fetch(`${base}/demander/app.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const js = await fetch(`${base}/demander/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
  });
});

test('un corps trop lourd reçoit un 413 lisible et le serveur reste debout', async () => {
  await withServer(async (base) => {
    const big = await post(base, JSON.stringify({ question: 'a'.repeat(20_000) }));
    assert.equal(big.status, 413);
    const body = await big.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /trop volumineuse/i);

    // La connexion n'est pas coupée en douce : la page répond encore.
    const after = await fetch(`${base}/demander`);
    assert.equal(after.status, 200);
  });
});

test('les entrées invalides sont refusées avant tout appel réseau', async () => {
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
