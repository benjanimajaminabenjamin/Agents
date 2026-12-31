import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

// Each entry upgrades the database by one version. Append; never edit.
export const MIGRATIONS = [`
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE keys(id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL, header TEXT NOT NULL,
  prefix TEXT NOT NULL, secret TEXT NOT NULL, hint TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER);
CREATE TABLE agents(id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, mode TEXT NOT NULL,
  budget REAL, web INTEGER NOT NULL, keys TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE runs(id TEXT PRIMARY KEY, agent TEXT NOT NULL, goal TEXT NOT NULL, mode TEXT NOT NULL, budget REAL NOT NULL,
  cost REAL NOT NULL DEFAULT 0, status TEXT NOT NULL, result TEXT, error TEXT, created INTEGER NOT NULL, finished INTEGER);
CREATE TABLE tasks(id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs ON DELETE CASCADE, seq INTEGER NOT NULL,
  kind TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT NOT NULL, needs TEXT NOT NULL, model TEXT NOT NULL,
  status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, retries INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0,
  state TEXT, output TEXT);
CREATE INDEX tasks_queue ON tasks(status, at);
CREATE INDEX tasks_run ON tasks(run, seq);
CREATE TABLE asks(id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs ON DELETE CASCADE, task TEXT NOT NULL,
  kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, created INTEGER NOT NULL);
CREATE INDEX asks_open ON asks(status);
CREATE TABLE events(id INTEGER PRIMARY KEY, run TEXT, task TEXT, ts INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
  cost REAL NOT NULL DEFAULT 0);
CREATE INDEX events_run ON events(run, id);
CREATE INDEX events_ts ON events(ts);`,
`ALTER TABLE keys ADD COLUMN service TEXT;
ALTER TABLE keys ADD COLUMN extra TEXT NOT NULL DEFAULT '{}';`,
`ALTER TABLE agents ADD COLUMN computer INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN browser INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'goal';
ALTER TABLE runs ADD COLUMN routine TEXT;
CREATE TABLE routines(id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, agent TEXT NOT NULL, goal TEXT NOT NULL, mode TEXT NOT NULL,
  at TEXT NOT NULL, enabled INTEGER NOT NULL, next INTEGER NOT NULL, run TEXT, created INTEGER NOT NULL);
CREATE TABLE ideas(id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, why TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE memories(id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE skills(id TEXT PRIMARY KEY, name TEXT NOT NULL, about TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE files(id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL);
CREATE TABLE devices(id TEXT PRIMARY KEY, sub TEXT NOT NULL, created INTEGER NOT NULL);`];

export const newId = () => randomBytes(9).toString('base64url');

export function openDb(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sql = new DatabaseSync(join(dir, 'dispatch.db'));
  sql.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  for (let v = sql.prepare('PRAGMA user_version').get().user_version; v < MIGRATIONS.length; v++) sql.exec(`BEGIN; ${MIGRATIONS[v]} PRAGMA user_version=${v + 1}; COMMIT;`);
  const cache = new Map();
  const stmt = q => cache.get(q) ?? cache.set(q, sql.prepare(q)).get(q);
  const db = {
    all: (q, ...a) => stmt(q).all(...a),
    get: (q, ...a) => stmt(q).get(...a),
    run: (q, ...a) => stmt(q).run(...a),
    insert: (t, row) => stmt(`INSERT INTO ${t}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row)),
    update: (t, id, row) => stmt(`UPDATE ${t} SET ${Object.keys(row).map(k => `${k}=?`)} WHERE id=?`).run(...Object.values(row), id),
    tx(fn) {
      sql.exec('BEGIN');
      try { const r = fn(); sql.exec('COMMIT'); return r; } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
    setting: (k, d) => { const r = db.get('SELECT v FROM meta WHERE k=?', k); return r ? JSON.parse(r.v) : d; },
    setSetting: (k, v) => db.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(v)),
    close: () => sql.close(),
  };
  return db;
}
