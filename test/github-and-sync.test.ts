import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createSession } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import type { CreateIssueInput, GitHubClient } from '../src/github.ts';
import {
  createGitHubClient,
  extractClosedIssueNumbers,
  parseGitHubRepo,
  verifyGitHubWebhookSignature,
} from '../src/github.ts';
import { buildServer } from '../src/server.ts';
import {
  buildForRequest,
  claimNextApproved,
  createRequest,
  createSyncBuildRequest,
  getRequest,
  importBuild,
  latestBuild,
  listRequests,
  upsertApp,
} from '../src/store.ts';
import { processRequest, withBuildNumber } from '../src/worker/pipeline.ts';
import type { AgentRunner } from '../src/worker/runner.ts';
import { DirectSandbox } from '../src/worker/sandbox.ts';
import { ALLOWED_EMAIL, makeRemoteApp, pushToRemote, registerApp, remoteState, sh, tempDir, testSetup } from './helpers.ts';

function signWebhook(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

function fakeGitHubClient(): GitHubClient & {
  created: CreateIssueInput[];
  handled: { repoUrl: string; issueNumber: number; comment: string; close?: boolean }[];
} {
  let seq = 40;
  const created: CreateIssueInput[] = [];
  const handled: { repoUrl: string; issueNumber: number; comment: string; close?: boolean }[] = [];
  return {
    enabled: true,
    created,
    handled,
    async createIssue(input) {
      created.push(input);
      seq += 1;
      const ref = parseGitHubRepo(input.repoUrl);
      const slug = ref ? ref.fullName : 'iam-oov/demo';
      return { number: seq, url: `https://github.com/${slug}/issues/${seq}` };
    },
    async markHandledByCerebro(repoUrl, issueNumber, comment, opts) {
      handled.push({ repoUrl, issueNumber, comment, close: opts?.close });
    },
  };
}

test('parseGitHubRepo, extractClosedIssueNumbers, and verifyGitHubWebhookSignature handle all formats', () => {
  assert.deepEqual(parseGitHubRepo('git@github.com:iam-oov/talkbuddy.git'), {
    owner: 'iam-oov',
    repo: 'talkbuddy',
    fullName: 'iam-oov/talkbuddy',
  });
  assert.deepEqual(parseGitHubRepo('https://github.com/iam-oov/jeep-obd2'), {
    owner: 'iam-oov',
    repo: 'jeep-obd2',
    fullName: 'iam-oov/jeep-obd2',
  });
  assert.equal(parseGitHubRepo('/tmp/local.git'), null);

  assert.deepEqual(
    extractClosedIssueNumbers('feat: add hint lifeline (#13)\n\nCloses #10\nFixes #10\nResolves #22'),
    [10, 22, 13],
  );

  const raw = Buffer.from('{"ref":"refs/heads/main"}', 'utf8');
  const sig = signWebhook(raw.toString('utf8'), 'top-secret');
  assert.equal(verifyGitHubWebhookSignature(raw, sig, 'top-secret'), true);
  assert.equal(verifyGitHubWebhookSignature(raw, sig, 'wrong-secret'), false);
  assert.equal(verifyGitHubWebhookSignature(raw, 'sha256=deadbeef', 'top-secret'), false);
  assert.equal(verifyGitHubWebhookSignature(raw, undefined, 'top-secret'), false);

  assert.equal(
    withBuildNumber('flutter build apk --release --target-platform android-arm64', 12),
    'flutter build apk --release --target-platform android-arm64 --build-number=12',
  );
  assert.equal(
    withBuildNumber('flutter build apk --release --build-number=5', 12),
    'flutter build apk --release --build-number=5',
  );
  assert.equal(withBuildNumber('mkdir -p out && echo apk > out/app.apk', 12), 'mkdir -p out && echo apk > out/app.apk');
});

test('createGitHubClient calls GitHub REST API for issue creation and handled-by-cerebro marking', async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/issues') && method === 'POST') {
      return new Response(JSON.stringify({ number: 77, html_url: 'https://github.com/iam-oov/talkbuddy/issues/77' }), {
        status: 201,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const client = createGitHubClient({ token: 'ghp_test', issueLabel: 'cerebro-idea', webhookSecret: '' }, fakeFetch);
  const created = await client.createIssue({
    repoUrl: 'git@github.com:iam-oov/talkbuddy.git',
    appName: 'TalkBuddy',
    text: 'Agregar modo práctica rápida',
    authorName: 'Valdo',
  });
  assert.equal(created.number, 77);
  assert.equal(created.url, 'https://github.com/iam-oov/talkbuddy/issues/77');

  await client.markHandledByCerebro('git@github.com:iam-oov/talkbuddy.git', 77, 'Hecho en Cerebro', { close: true });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[1].url.endsWith('/issues/77/labels'), true);
  assert.equal(calls[2].url.endsWith('/issues/77/comments'), true);
  assert.equal(calls[3].method, 'PATCH');
  assert.deepEqual(calls[3].body, { state: 'closed' });
});

test('default submission opens GitHub Issue, manual direct mode queues worker, and run-local promotes with GitHub label', async () => {
  const { config, db } = testSetup();
  upsertApp(db, {
    slug: 'talkbuddy',
    name: 'TalkBuddy',
    repoUrl: 'git@github.com:iam-oov/talkbuddy.git',
    branch: 'main',
    appDir: 'app',
    allowedPaths: ['app/lib/'],
    protectedPaths: ['app/lib/core/'],
    prepareCmd: '',
    testCmd: 'true',
    buildCmd: 'true',
    apkPath: 'app/out.apk',
  });
  const gh = fakeGitHubClient();
  let wakes = 0;
  const app = buildServer({ config, db, github: gh, wakeWorker: () => wakes++ });
  const token = createSession(db, ALLOWED_EMAIL, 'Valdo', 30);

  // Default mobile submission creates a GitHub Issue without waking local AI worker
  const issueRes = await app.inject({
    method: 'POST',
    url: '/api/apps/talkbuddy/requests',
    headers: { authorization: `Bearer ${token}` },
    payload: { text: 'Agregar botón de repetir última frase' },
  });
  assert.equal(issueRes.statusCode, 201);
  const issueReq = issueRes.json().request;
  assert.equal(issueReq.status, 'issue');
  assert.equal(issueReq.issueNumber, 41);
  assert.equal(issueReq.runnableLocally, true);
  assert.equal(wakes, 0);
  assert.equal(gh.created.length, 1);

  // Explicit mode: "direct" bypasses GitHub Issues and queues directly in Cerebro
  const directRes = await app.inject({
    method: 'POST',
    url: '/api/apps/talkbuddy/requests',
    headers: { authorization: `Bearer ${token}` },
    payload: { text: 'Corregir color del botón ahora mismo', mode: 'direct' },
  });
  assert.equal(directRes.statusCode, 201);
  assert.equal(directRes.json().request.status, 'approved');
  assert.equal(directRes.json().request.issueNumber, null);
  assert.equal(wakes, 1);

  // Promoting an existing Issue request moves it to approved, wakes worker, and tags GitHub
  const promoteRes = await app.inject({
    method: 'POST',
    url: `/api/apps/talkbuddy/requests/${issueReq.id}/run-local`,
    headers: { authorization: `Bearer ${token}` },
    payload: { allowCore: true },
  });
  assert.equal(promoteRes.statusCode, 200);
  assert.equal(promoteRes.json().request.status, 'approved');
  assert.equal(getRequest(db, issueReq.id)?.forced, true);
  assert.equal(wakes, 2);
  assert.equal(gh.handled.length, 1);
  assert.equal(gh.handled[0].issueNumber, 41);
  assert.equal(gh.handled[0].close, undefined);

  // /admin renders Issues tab and supports discarding an Issue (closing it on GitHub)
  const webCreate = await app.inject({
    method: 'POST',
    url: '/admin/requests',
    headers: { cookie: `cb_session=${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'app=talkbuddy&text=Otra+idea+para+el+juez',
  });
  assert.equal(webCreate.statusCode, 303);
  assert.match(webCreate.headers.location ?? '', /box=issues/);
  const createdIssueId = listRequests(db, { statuses: ['issue'] })[0].id;

  const adminHtml = await app.inject({
    method: 'GET',
    url: `/admin?box=issues&id=${createdIssueId}`,
    headers: { cookie: `cb_session=${token}` },
  });
  assert.equal(adminHtml.statusCode, 200);
  assert.match(adminHtml.body, /Run in Cerebro/);
  assert.match(adminHtml.body, /#42/);

  const cancelWeb = await app.inject({
    method: 'POST',
    url: `/admin/requests/${createdIssueId}/cancel`,
    headers: { cookie: `cb_session=${token}` },
  });
  assert.equal(cancelWeb.statusCode, 303);
  assert.equal(getRequest(db, createdIssueId)?.status, 'discarded');
  assert.equal(gh.handled.at(-1)?.issueNumber, 42);
  assert.equal(gh.handled.at(-1)?.close, true);

  await app.close();
  db.close();
});

test('POST /webhooks/github verifies HMAC signature and enqueues sync_build for new main commits only', async () => {
  const dir = tempDir();
  const secret = 'webhook-secret-123';
  const config = loadConfig({
    DATA_DIR: dir,
    ALLOWED_EMAILS: ALLOWED_EMAIL,
    SANDBOX: 'none',
    GITHUB_WEBHOOK_SECRET: secret,
  } as NodeJS.ProcessEnv);
  const db = openDb(config.dbPath);
  upsertApp(db, {
    slug: 'jeep-obd2',
    name: 'Jeep OBD2',
    repoUrl: 'git@github.com:iam-oov/jeep-obd2.git',
    branch: 'main',
    allowedPaths: ['lib/'],
    protectedPaths: ['lib/core/'],
    prepareCmd: '',
    testCmd: 'true',
    buildCmd: 'true',
    apkPath: 'out.apk',
  });
  let wakes = 0;
  const app = buildServer({ config, db, wakeWorker: () => wakes++ });

  // Invalid signature rejected with 401
  const bad = await app.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=bad' },
    payload: '{}',
  });
  assert.equal(bad.statusCode, 401);

  // Ping responds 200
  const pingBody = JSON.stringify({ zen: 'Keep it logically awesome.' });
  const ping = await app.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'ping',
      'x-hub-signature-256': signWebhook(pingBody, secret),
    },
    payload: pingBody,
  });
  assert.equal(ping.statusCode, 200);
  assert.equal(ping.json().pong, true);

  // Feature branch push is ignored
  const sha = 'a'.repeat(40);
  const featBody = JSON.stringify({
    ref: 'refs/heads/feat/test',
    after: sha,
    repository: { full_name: 'iam-oov/jeep-obd2' },
    head_commit: { message: 'wip' },
  });
  const featRes = await app.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'x-hub-signature-256': signWebhook(featBody, secret),
    },
    payload: featBody,
  });
  assert.equal(featRes.statusCode, 200);
  assert.equal(featRes.json().ignored, 'other_branch');
  assert.equal(wakes, 0);

  // Main branch push enqueues sync_build and wakes worker
  const mainBody = JSON.stringify({
    ref: 'refs/heads/main',
    after: sha,
    repository: { full_name: 'iam-oov/jeep-obd2' },
    head_commit: { message: 'feat: mostrar temperatura de aceite\n\nCloses #7' },
  });
  const mainRes = await app.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'x-hub-signature-256': signWebhook(mainBody, secret),
    },
    payload: mainBody,
  });
  assert.equal(mainRes.statusCode, 202);
  const queuedId = mainRes.json().requestId as number;
  assert.equal(getRequest(db, queuedId)?.kind, 'sync_build');
  assert.equal(getRequest(db, queuedId)?.pushedSha, sha);
  assert.equal(wakes, 1);

  // Duplicate webhook for same SHA is ignored
  const dupRes = await app.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'x-hub-signature-256': signWebhook(mainBody, secret),
    },
    payload: mainBody,
  });
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json().ignored, 'already_built');
  assert.equal(wakes, 1);

  await app.close();
  db.close();
});

test('sync_build skips testCmd and AI, publishes APK without pushing back to main, and closes linked issue request', async () => {
  const { config, db } = testSetup();
  const { remote, app } = makeRemoteApp();
  // Make testCmd intentionally fail to prove sync_build does NOT run testCmd
  app.testCmd = 'exit 99';
  registerApp(db, app);

  // Seed an earlier build v3 so sync_build bumps to v4
  importBuild(db, {
    appSlug: app.slug,
    versionCode: 3,
    apkFile: 'demo-v3-seed.apk',
    commitSha: '1'.repeat(40),
  });

  // Create an open Cerebro issue request linked to GitHub Issue #42
  const linkedIssue = createRequest(db, {
    appSlug: app.slug,
    text: 'Nueva pantalla de diagnóstico',
    status: 'issue',
    issueNumber: 42,
    issueUrl: 'https://github.com/iam-oov/demo/issues/42',
  });
  assert.equal(linkedIssue.ok, true);

  // Push an external merged PR commit to origin/main referencing Closes #42
  pushToRemote(remote, 'main', { 'lib/diag.dart': 'const ok = true;\n' }, 'feat: nueva pantalla de diagnóstico (#43)\n\nCloses #42');
  const headSha = sh(remote, 'git', 'rev-parse', 'refs/heads/main');
  const logBefore = remoteState(remote).log;

  const syncReq = createSyncBuildRequest(db, { appSlug: app.slug, sha: headSha, text: 'Sync build' });
  const claimed = claimNextApproved(db);
  assert.equal(claimed?.id, syncReq.id);

  let aiCalled = false;
  const neverCalledRunner: AgentRunner = {
    async implement() {
      aiCalled = true;
      throw new Error('AI should never be called for sync_build');
    },
    async toSpanish(t) {
      return t;
    },
  };

  await processRequest({ db, config, runner: neverCalledRunner, sandbox: new DirectSandbox() }, claimed!);

  assert.equal(aiCalled, false);
  assert.equal(getRequest(db, syncReq.id)?.status, 'built');
  const build = buildForRequest(db, syncReq.id);
  assert.ok(build);
  assert.equal(build.versionCode, 4);
  assert.equal(build.commitSha, headSha);
  assert.equal(latestBuild(db, app.slug)?.versionCode, 4);
  assert.equal(fs.existsSync(path.join(config.apksDir, app.slug, build.apkFile)), true);

  // origin/main must not receive any extra commit from sync_build
  assert.deepEqual(remoteState(remote).log, logBefore);

  // Original Cerebro issue request #42 is automatically closed as built
  assert.equal(getRequest(db, linkedIssue.request.id)?.status, 'built');
  db.close();
});

test('openDb migrates existing v1 database in-place to add issue_number and issue_url without archiving', () => {
  const dir = tempDir('brain-v1-upgrade-');
  const file = path.join(dir, 'brain.db');
  // Simulate pre-existing v1 DB missing issue_number and issue_url
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE apps (slug TEXT PRIMARY KEY, name TEXT NOT NULL, repo_url TEXT NOT NULL, branch TEXT NOT NULL DEFAULT 'main', app_dir TEXT NOT NULL DEFAULT '', allowed_paths TEXT NOT NULL, protected_paths TEXT NOT NULL DEFAULT '[]', prepare_cmd TEXT NOT NULL DEFAULT '', test_cmd TEXT NOT NULL, build_cmd TEXT NOT NULL, apk_path TEXT NOT NULL, favorite INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, app_slug TEXT NOT NULL, author_email TEXT, author_name TEXT, kind TEXT NOT NULL DEFAULT 'change', text TEXT NOT NULL, revert_sha TEXT, pushed_sha TEXT, forced INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'approved', reason TEXT, log TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
    INSERT INTO apps (slug, name, repo_url, allowed_paths, test_cmd, build_cmd, apk_path, created_at) VALUES ('demo', 'Demo', 'git@github.com:iam-oov/demo.git', '["lib/"]', 'true', 'true', 'out.apk', 1);
    INSERT INTO requests (app_slug, text, created_at) VALUES ('demo', 'Existing row', 1);
    PRAGMA user_version = 1;
  `);
  legacy.close();

  const upgraded = openDb(file);
  const cols = (upgraded.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('issue_number'));
  assert.ok(cols.includes('issue_url'));
  const rows = listRequests(upgraded, { appSlug: 'demo' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'Existing row');
  assert.equal(rows[0].issueNumber, null);
  upgraded.close();
});
