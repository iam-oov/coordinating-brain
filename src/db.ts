import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (
  slug            TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  repo_url        TEXT NOT NULL,
  branch          TEXT NOT NULL DEFAULT 'main',
  app_dir         TEXT NOT NULL DEFAULT '',
  allowed_paths   TEXT NOT NULL,
  protected_paths TEXT NOT NULL DEFAULT '[]',
  prepare_cmd     TEXT NOT NULL DEFAULT '',
  test_cmd        TEXT NOT NULL,
  build_cmd       TEXT NOT NULL,
  apk_path        TEXT NOT NULL,
  favorite        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  name       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash   TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  verifier     TEXT NOT NULL,
  nonce        TEXT NOT NULL,
  next         TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS download_tokens (
  token_hash TEXT PRIMARY KEY,
  app_slug   TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_failures (
  id INTEGER PRIMARY KEY,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_failures_ip ON auth_failures(ip, at);

CREATE TABLE IF NOT EXISTS requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  app_slug     TEXT NOT NULL REFERENCES apps(slug),
  author_email TEXT,
  author_name  TEXT,
  kind         TEXT NOT NULL DEFAULT 'change',
  text         TEXT NOT NULL,
  revert_sha   TEXT,
  pushed_sha   TEXT,
  issue_number INTEGER,
  issue_url    TEXT,
  forced       INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'approved',
  reason       TEXT,
  log          TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS requests_status ON requests(status, id);

CREATE TABLE IF NOT EXISTS builds (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id   INTEGER NOT NULL REFERENCES requests(id),
  app_slug     TEXT NOT NULL REFERENCES apps(slug),
  version_code INTEGER NOT NULL,
  apk_file     TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS builds_app ON builds(app_slug, id);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER REFERENCES requests(id) ON DELETE SET NULL,
  app_slug      TEXT NOT NULL,
  agent         TEXT NOT NULL,
  model         TEXT NOT NULL,
  cost_usd      REAL,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  duration_ms   INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_runs_created ON usage_runs(created_at);

CREATE TABLE IF NOT EXISTS device_push_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  app_slug   TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
  platform   TEXT NOT NULL DEFAULT 'android',
  token      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(app_slug, token)
);
CREATE INDEX IF NOT EXISTS device_push_tokens_app ON device_push_tokens(app_slug);

CREATE TABLE IF NOT EXISTS voice_calls (
  id            TEXT PRIMARY KEY,
  app_slug      TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
  request_id    INTEGER REFERENCES requests(id) ON DELETE SET NULL,
  direction     TEXT NOT NULL,
  trigger_event TEXT NOT NULL DEFAULT 'user_call',
  reason        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'ringing',
  transcript    TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  answered_at   INTEGER,
  ended_at      INTEGER
);
CREATE INDEX IF NOT EXISTS voice_calls_app ON voice_calls(app_slug, created_at DESC);
`;

export const SCHEMA_VERSION = 1;

function ensureRequestColumns(db: Db): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has('issue_number')) db.exec('ALTER TABLE requests ADD COLUMN issue_number INTEGER;');
  if (!cols.has('issue_url')) db.exec('ALTER TABLE requests ADD COLUMN issue_url TEXT;');
}

function initializeSchema(db: Db): void {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (current === SCHEMA_VERSION) {
    ensureRequestColumns(db);
    return;
  }
  if (current > 0) {
    throw new Error(`Unsupported database schema version ${current}.`);
  }
  tx(db, () => {
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  });
}

function archiveLegacyDb(file: string, version: number): string {
  const backup = `${file}.legacy-v${version}-${Date.now()}.bak`;
  fs.renameSync(file, backup);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${file}${suffix}`;
    if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
  }
  return backup;
}

export function openDb(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  let db = new DatabaseSync(file);
  if (file !== ':memory:') {
    const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (current > 0 && current !== SCHEMA_VERSION) {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
      }
      db.close();
      const backup = archiveLegacyDb(file, current);
      console.log(`Archived legacy schema v${current} database to ${backup}; creating clean v${SCHEMA_VERSION} database.`);
      db = new DatabaseSync(file);
    }
  }
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  initializeSchema(db);
  return db;
}

export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
