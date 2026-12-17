import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { SCHEMA_VERSION, openDb } from '../src/db.ts';
import { JEEP_OBD2 } from '../src/apps.ts';
import { listApps, upsertApp } from '../src/store.ts';
import { tempDir } from './helpers.ts';

test('a fresh database initializes clean v1 tables with no legacy multi-user tables and reopens cleanly', () => {
  const file = path.join(tempDir(), 'brain.db');
  const db = openDb(file);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
  assert.deepEqual(tables, [
    'apps',
    'auth_failures',
    'builds',
    'device_push_tokens',
    'download_tokens',
    'oauth_states',
    'requests',
    'sessions',
    'settings',
    'usage_runs',
    'voice_calls',
  ]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  upsertApp(db, JEEP_OBD2);
  db.close();

  const reopened = openDb(file);
  assert.equal(listApps(reopened).length, 1);
  reopened.close();
});

test('opening a database with a legacy schema version archives it and creates a clean v1 database', () => {
  const dir = tempDir();
  const file = path.join(dir, 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec('PRAGMA user_version = 6;');
  legacy.close();

  const db = openDb(file);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();

  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('legacy.db.legacy-v6-'));
  assert.equal(backups.length, 1);
});
