/**
 * D1-backed storage for the Cloudflare Workers deployment.
 *
 * Two tables:
 *   kv     (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)
 *          cache/markets, cache/status, cache/alerts, aiJob, refreshLock
 *   ledger (seq INTEGER PRIMARY KEY, raw TEXT, hash TEXT)
 *          one row per exact JSON line of the append-only ledger
 *
 * Appends are serialized by a conditional INSERT: the new row is written only
 * if the last stored hash is still the one the new line was chained to, so two
 * concurrent writers can never fork the chain.
 */
import { randomUUID } from 'node:crypto';

import { GENESIS_HASH, hashEntry, inspectLedger } from '../ledger.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS ledger (
     seq INTEGER PRIMARY KEY,
     raw TEXT NOT NULL,
     hash TEXT NOT NULL
   )`,
];

let schemaReady = null;

function ready(db) {
  if (!schemaReady) {
    schemaReady = db.batch(SCHEMA.map((sql) => db.prepare(sql))).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export function createStore(db) {
  return {
    async get(key) {
      await ready(db);
      const row = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
      if (!row) return null;
      try {
        return JSON.parse(row.value);
      } catch {
        return null;
      }
    },

    async put(key, value) {
      await ready(db);
      await db
        .prepare(
          `INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(key, JSON.stringify(value), new Date().toISOString())
        .run();
    },

    async delete(key) {
      await ready(db);
      await db.prepare('DELETE FROM kv WHERE key = ?').bind(key).run();
    },

    /** Acquire a short-lived lease stored in kv; returns a release function or null. */
    async acquireLock(key, ttlMs) {
      await ready(db);
      const id = randomUUID();
      const now = Date.now();
      const res = await db
        .prepare(
          `INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
           WHERE json_extract(kv.value, '$.at') < ?4`,
        )
        .bind(key, JSON.stringify({ id, at: now }), new Date(now).toISOString(), now - ttlMs)
        .run();
      if (!res?.meta?.changes) return null;
      return async () => {
        await db
          .prepare(`DELETE FROM kv WHERE key = ?1 AND json_extract(value, '$.id') = ?2`)
          .bind(key, id)
          .run();
      };
    },

    async readRawLedger() {
      await ready(db);
      const { results } = await db.prepare('SELECT raw FROM ledger ORDER BY seq ASC').all();
      return (results || []).map((r) => r.raw).join('\n') + (results?.length ? '\n' : '');
    },

    async readLedger() {
      const raw = await this.readRawLedger();
      const { entries, integrity } = inspectLedger(raw);
      return {
        entries,
        integrity,
        predictions: entries.filter((e) => e.type === 'prediction'),
        resolutions: entries.filter((e) => e.type === 'resolution'),
        recoveries: entries.filter((e) => e.type === 'recovery'),
      };
    },

    async appendEntry(entry, { now = new Date() } = {}) {
      await ready(db);
      const nowDate = now instanceof Date ? now : new Date(now);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const raw = await this.readRawLedger();
        const { lines, entries, integrity } = inspectLedger(raw);
        if (!integrity.valid) {
          // Keep only the verified prefix and seal a recovery entry into the chain.
          const unsigned = {
            type: 'recovery',
            id: randomUUID(),
            createdAt: nowDate.toISOString(),
            prevHash: integrity.lastHash,
            kind: 'broken-chain',
            reason: `Ledger automatically repaired: ${integrity.reason} at line ${integrity.brokenAt + 1}.`,
            brokenAt: integrity.brokenAt,
            brokenReason: integrity.reason,
            verifiedEntriesKept: entries.length,
            droppedLines: lines.length - entries.length,
          };
          const recovery = { ...unsigned, hash: hashEntry(unsigned.prevHash, unsigned) };
          const kept = [...lines.slice(0, entries.length), JSON.stringify(recovery)];
          await db.batch([
            db.prepare('DELETE FROM ledger'),
            ...kept.map((line, i) => {
              const hash = JSON.parse(line).hash;
              return db.prepare('INSERT INTO ledger (seq, raw, hash) VALUES (?, ?, ?)').bind(i + 1, line, hash);
            }),
          ]);
          continue;
        }

        const unsigned = {
          ...entry,
          id: entry.id || randomUUID(),
          createdAt: entry.createdAt || nowDate.toISOString(),
          prevHash: integrity.lastHash,
        };
        const full = { ...unsigned, hash: hashEntry(unsigned.prevHash, unsigned) };
        const res = await db
          .prepare(
            `INSERT INTO ledger (seq, raw, hash)
             SELECT COALESCE(MAX(seq), 0) + 1, ?1, ?2 FROM ledger
             WHERE ?3 = COALESCE((SELECT hash FROM ledger ORDER BY seq DESC LIMIT 1), ?4)`,
          )
          .bind(JSON.stringify(full), full.hash, integrity.lastHash, GENESIS_HASH)
          .run();
        if (res?.meta?.changes === 1) return full;
      }
      throw new Error('Ledger append conflict: too many concurrent writers.');
    },
  };
}
