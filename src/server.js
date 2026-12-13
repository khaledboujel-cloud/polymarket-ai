#!/usr/bin/env node
/**
 * Interface web locale — une seule page, le même moteur que le CLI.
 *
 *   npm run web             → http://127.0.0.1:8787
 *   PORT=9000 npm run web   → autre port
 *
 * Aucune dépendance : node:http sert la page et expose POST /api/ask, qui
 * appelle retrieve() → composeAnswer() → renderBrief(), exactement le pipeline
 * du CLI. Le texte renvoyé est celui du CLI, URLs Polymarket comprises.
 */
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { retrieve } from './retrieve.js';
import { composeAnswer } from './answer.js';
import { renderBrief } from './render.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_QUESTION = 500;
const MAX_BODY = 16_384;

const STATIC = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
]);

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(res, entry) {
  try {
    const body = await readFile(path.join(PUBLIC_DIR, entry.file));
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': entry.type,
      'content-length': body.length,
      'cache-control': 'no-cache',
    });
    res.end(body);
  } catch {
    sendJson(res, 500, { ok: false, error: 'Fichier de l’interface introuvable.' });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Requête trop volumineuse.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleAsk(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    sendJson(res, err.status || 400, { ok: false, error: err.message });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'Requête invalide : JSON attendu.' });
    return;
  }

  const question = String(payload?.question ?? '').replace(/\s+/g, ' ').trim();
  if (!question) {
    sendJson(res, 400, { ok: false, error: 'Posez une question.' });
    return;
  }
  if (question.length > MAX_QUESTION) {
    sendJson(res, 400, { ok: false, error: `Question trop longue (${MAX_QUESTION} caractères maximum).` });
    return;
  }

  try {
    // Même moteur, mêmes réglages par défaut que le CLI.
    const result = await retrieve(question, { top: 6, poolPages: 2 });
    const brief = await composeAnswer(result, { useLlm: true });
    const text = renderBrief(brief, { color: false });
    sendJson(res, 200, { ok: true, question: brief.question, kind: brief.kind, text });
  } catch (err) {
    sendJson(res, 502, {
      ok: false,
      error: err?.message || 'La récupération des marchés a échoué.',
      hint: err?.hint || null,
    });
  }
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204, SECURITY_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET' && STATIC.has(url.pathname)) {
    await serveStatic(res, STATIC.get(url.pathname));
    return;
  }

  if (url.pathname === '/api/ask') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Méthode non autorisée : utilisez POST.' });
      return;
    }
    await handleAsk(req, res);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Page inconnue.' });
}

export function createServer() {
  return createHttpServer((req, res) => {
    route(req, res).catch((err) => {
      console.error('[web]', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Erreur interne du serveur.' });
      else res.end();
    });
  });
}

function start() {
  const requested = Number(process.env.PORT);
  const port = Number.isInteger(requested) && requested >= 0 && requested <= 65_535 ? requested : 8787;
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();

  server.listen(port, host, () => {
    // PORT=0 laisse le système choisir : on affiche le port réellement ouvert.
    const bound = server.address()?.port ?? port;
    const shown = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`Polymarket Predict — interface web sur http://${shown}:${bound}`);
  });

  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const runDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (runDirectly) start();
