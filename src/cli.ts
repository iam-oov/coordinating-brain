import fs from 'node:fs';

import { JEEP_OBD2, TALK_BUDDY } from './apps.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { getApp, importBuild, listApps, maxVersionCode, upsertApp } from './store.ts';
import { storeApk } from './worker/pipeline.ts';

const [command, ...args] = process.argv.slice(2);
const config = loadConfig();
const db = openDb(config.dbPath);

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function need(value: string | undefined, what: string): string {
  if (!value) {
    console.error(`Missing ${what}.`);
    process.exit(2);
  }
  return value;
}

switch (command) {
  case 'app:jeep':
    upsertApp(db, JEEP_OBD2);
    console.log(`App ${JEEP_OBD2.slug} registered.`);
    break;
  case 'app:talkbuddy':
    upsertApp(db, TALK_BUDDY);
    console.log(`App ${TALK_BUDDY.slug} registered.`);
    break;
  case 'app:list':
    for (const a of listApps(db)) console.log(`${a.slug}\t${a.name}\t${a.repoUrl}\t${a.allowedPaths.join(',')}`);
    break;
  case 'build:import': {
    const slug = need(args[0], 'app slug');
    const apk = need(args[1], 'APK path');
    const versionCode = Number(need(args[2], 'version code'));
    const sha = need(args[3], 'commit SHA');
    const app = getApp(db, slug) ?? fail(`Unknown app ${slug}.`);
    if (!fs.existsSync(apk)) fail(`APK not found: ${apk}`);
    if (!Number.isInteger(versionCode) || versionCode <= maxVersionCode(db, slug)) {
      fail(`Version code must be an integer above ${maxVersionCode(db, slug)}.`);
    }
    if (!/^[0-9a-f]{7,40}$/.test(sha)) fail('Commit SHA must be 7-40 hex characters.');
    const apkFile = storeApk(config.apksDir, app.slug, apk, versionCode, sha);
    importBuild(db, { appSlug: app.slug, versionCode, apkFile, commitSha: sha });
    console.log(`Build ${apkFile} imported for ${app.slug}.`);
    break;
  }
  default:
    console.error('Commands: app:jeep, app:talkbuddy, app:list, build:import');
    process.exit(2);
}
db.close();
