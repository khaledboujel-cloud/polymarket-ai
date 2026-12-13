#!/usr/bin/env node
/**
 * Interface web locale — une seule page, le même moteur que le CLI.
 *
 *   npm run web             → http://127.0.0.1:8787
 *   PORT=9000 npm run web   → autre port
 *
 * node:http sert la page et expose POST /api/ask, qui appelle askQuestion() :
 * même .env, mêmes défauts et même pipeline que le CLI.
 */
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { askQuestion } from './engine.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_QUESTION = 500;
const MAX_BODY = 16_384;

/** chemin → [fichier, type]. '/' et '/index.html' partagent la même entrée. */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sequence.js': ['sequence.js', 'text/javascript; charset=utf-8'],
};

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function send(res, status, body, type, cache) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': cache,
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  send(res, status, JSON.stringify(payload), 'application/json; charset=utf-8', 'no-store');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      // Au-delà de la limite on draine sans stocker : couper la socket
      // empêcherait le client de lire le 413 qui part juste après.
      if (tooBig) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        tooBig = true;
        chunks.length = 0;
        const limit = `${MAX_BODY / 1024} Ko`;
        reject(Object.assign(new Error(`Requête trop volumineuse : ${limit} maximum.`), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooBig) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!tooBig) reject(err);
    });
  });
}

async function handleAsk(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  let question;
  try {
    question = String(JSON.parse(raw || '{}')?.question ?? '').replace(/\s+/g, ' ').trim();
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Requête invalide : JSON attendu.' });
  }
  if (!question) return sendJson(res, 400, { ok: false, error: 'Posez une question.' });
  if (question.length > MAX_QUESTION) {
    return sendJson(res, 400, {
      ok: false,
      error: `Question trop longue (${MAX_QUESTION} caractères maximum).`,
    });
  }

  try {
    const { question: asked, kind, text } = await askQuestion(question);
    sendJson(res, 200, { ok: true, question: asked, kind, text });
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
    return res.end();
  }

  const entry = STATIC[url.pathname === '/index.html' ? '/' : url.pathname];
  if (req.method === 'GET' && entry) {
    try {
      const body = await readFile(path.join(PUBLIC_DIR, entry[0]));
      // La limite de longueur vit dans MAX_QUESTION, pas dans le HTML.
      const html =
        entry[0] === 'index.html'
          ? body.toString('utf8').replaceAll('__MAX_QUESTION__', String(MAX_QUESTION))
          : body;
      return send(res, 200, html, entry[1], 'no-cache');
    } catch {
      return sendJson(res, 500, { ok: false, error: 'Fichier de l’interface introuvable.' });
    }
  }

  if (url.pathname === '/api/ask') {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'Méthode non autorisée : utilisez POST.' });
    }
    return handleAsk(req, res);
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
    console.log(`Polymarket Predict — interface web sur http://${host === '0.0.0.0' ? 'localhost' : host}:${bound}`);
  });

  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const runDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (runDirectly) start();
