import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { TALK_BUDDY } from '../src/apps.ts';
import { buildServer } from '../src/server.ts';
import {
  createRequest,
  getAppSettingsOverride,
  getBrainSettings,
  getRequest,
  getUsageSummary,
  recordUsageRun,
  resolveAppSettings,
  saveAppSettingsOverride,
  saveBrainSettings,
  upsertApp,
} from '../src/store.ts';
import { AgyCliRunner } from '../src/worker/agyRunner.ts';
import { checkDiff, gateRules } from '../src/worker/diffGate.ts';
import { DynamicAgentRunner } from '../src/worker/dynamicRunner.ts';
import { processRequest } from '../src/worker/pipeline.ts';
import { DirectSandbox } from '../src/worker/sandbox.ts';
import { ALLOWED_EMAIL, fakeGoogle, gitInit, makeRemoteApp, sh, tempDir, testSetup } from './helpers.ts';

function writeExecutableScript(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

test('Console config dashboard saves global & per-app settings and displays usage vs remaining budget', async () => {
  const { config, db } = testSetup();
  upsertApp(db, TALK_BUDDY);
  const google = await fakeGoogle();
  const server = buildServer({ config, db, google: google.auth });

  // Web login as whitelisted owner
  const start = await server.inject({ method: 'GET', url: '/auth/google/start?next=%2Fadmin' });
  const loc = new URL(String(start.headers.location));
  const oauthCookie = (Array.isArray(start.headers['set-cookie']) ? start.headers['set-cookie'][0] : String(start.headers['set-cookie'])).split(';')[0];
  const code = google.codeFor({ sub: 'g-owner', email: ALLOWED_EMAIL, name: 'Owner', nonce: loc.searchParams.get('nonce') ?? undefined });
  const cb = await server.inject({ method: 'GET', url: `/auth/google/callback?code=${code}&state=${loc.searchParams.get('state')}`, headers: { cookie: oauthCookie } });
  const sessionCookie = (Array.isArray(cb.headers['set-cookie']) ? cb.headers['set-cookie'][0] : String(cb.headers['set-cookie'])).split(';')[0];

  const postGlobal = await server.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agent=agy&claudeModel=claude-sonnet-5-5&claudeMaxBudgetUsd=4&agyModel=gemini-4-carbon-high&agyEffort=medium&agyTimeoutMinutes=12&maxAttempts=3&monthlyBudgetUsd=80&ringOnBuilt=1&ringOnFail=0',
  });
  assert.equal(postGlobal.statusCode, 303);

  const saved = getBrainSettings(db, config);
  assert.equal(saved.agent, 'agy');
  assert.equal(saved.claudeModel, 'claude-sonnet-5-5');
  assert.equal(saved.agyModel, 'gemini-4-carbon-high');
  assert.equal(saved.agyEffort, 'medium');
  assert.equal(saved.agyTimeoutMinutes, 12);
  assert.equal(saved.maxAttempts, 3);
  assert.equal(saved.monthlyBudgetUsd, 80);
  assert.equal(saved.ringOnFail, false);

  // Out-of-range maxAttempts and agyTimeoutMinutes are clamped server-side
  await server.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agyTimeoutMinutes=999&maxAttempts=99',
  });
  assert.equal(getBrainSettings(db, config).agyTimeoutMinutes, 60);
  assert.equal(getBrainSettings(db, config).maxAttempts, 5);
  await server.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agyTimeoutMinutes=12&maxAttempts=3',
  });

  // Invalid / typo model strings must be ignored by server-side validation
  const postInvalidGlobal = await server.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agent=agy&claudeModel=claude-typo&agyModel=gemini-4-neon-hi&geminiLiveModel=broken-live',
  });
  assert.equal(postInvalidGlobal.statusCode, 303);
  const afterInvalid = getBrainSettings(db, config);
  assert.equal(afterInvalid.claudeModel, 'claude-sonnet-5-5');
  assert.equal(afterInvalid.agyModel, 'gemini-4-carbon-high');
  assert.equal(afterInvalid.geminiLiveModel, config.voice.model);

  // Cross-agent model override (agy model on claude agent) is cleared to inherit
  const postMismatch = await server.inject({
    method: 'POST',
    url: '/admin/apps/talkbuddy/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agent=claude&model=gemini-4-neon-high',
  });
  assert.equal(postMismatch.statusCode, 303);
  assert.deepEqual(getAppSettingsOverride(db, 'talkbuddy'), { agent: 'claude' });

  const postApp = await server.inject({
    method: 'POST',
    url: '/admin/apps/talkbuddy/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agent=claude&model=claude-opus-5-5',
  });
  assert.equal(postApp.statusCode, 303);
  assert.deepEqual(getAppSettingsOverride(db, 'talkbuddy'), {
    agent: 'claude',
    model: 'claude-opus-5-5',
  });

  const resolved = resolveAppSettings(db, config, 'talkbuddy');
  assert.equal(resolved.agent, 'claude');
  assert.equal(resolved.claudeModel, 'claude-opus-5-5');

  recordUsageRun(db, { appSlug: 'talkbuddy', agent: 'claude', model: 'claude-opus-5-5', costUsd: 1.25, durationMs: 4200 });
  recordUsageRun(db, { appSlug: 'talkbuddy', agent: 'agy', model: 'gemini-4-carbon-high', costUsd: 0.35, durationMs: 3100 });
  const usage = getUsageSummary(db, config);
  assert.equal(usage.monthRuns, 2);
  assert.equal(Number(usage.monthCostUsd.toFixed(2)), 1.6);
  assert.equal(Number(usage.remainingBudgetUsd.toFixed(2)), 78.4);

  const adminHtml = await server.inject({ method: 'GET', url: '/admin?view=settings', headers: { cookie: sessionCookie } });
  assert.equal(adminHtml.statusCode, 200);
  assert.ok(adminHtml.body.includes('<h2 id="usage-title">Usage</h2>'));
  assert.ok(adminHtml.body.includes('$1.60'));
  assert.ok(adminHtml.body.includes('$78.40'));
  assert.equal(postGlobal.headers.location, '/admin?view=settings&saved=1#config');
  assert.ok(!adminHtml.body.includes('Settings saved.'));
  assert.ok(adminHtml.body.includes('<input type="radio" name="agent" value="agy" checked>'));
  assert.ok(adminHtml.body.includes('class="form-grid agent-fields claude-only"'));
  assert.ok(adminHtml.body.includes('class="form-grid agent-fields agy-only"'));
  // All 4 model fields must be closed <select> dropdowns (no free-text inputs or datalists)
  assert.ok(adminHtml.body.includes('<select name="claudeModel">'));
  assert.ok(adminHtml.body.includes('<select name="agyModel">'));
  assert.ok(adminHtml.body.includes('<select name="geminiLiveModel">'));
  assert.ok(adminHtml.body.includes('<select name="model" data-ov-model>'));
  assert.ok(adminHtml.body.includes('name="agyTimeoutMinutes"'));
  assert.ok(adminHtml.body.includes('name="maxAttempts"'));
  assert.doesNotMatch(adminHtml.body, /<datalist|<input[^>]+name="(claudeModel|agyModel|geminiLiveModel|model)"/);
  assert.doesNotMatch(adminHtml.body, /autoApprove|Auto-approve/);
  const savedHtml = await server.inject({ method: 'GET', url: '/admin?view=settings&saved=1', headers: { cookie: sessionCookie } });
  assert.ok(savedHtml.body.includes('Settings saved.'));
  assert.ok(savedHtml.body.includes('Now: claude · claude-opus-5-5'));

  // Unauthenticated caller cannot modify config
  const denied = await server.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'agent=agy',
  });
  assert.equal(denied.statusCode, 403);

  // Custom .env models remain valid options in the select catalog and pass validation
  const envConfig = {
    ...config,
    voice: { ...config.voice, model: 'gemini-2.5-flash-native-audio-preview-12-2025' },
  };
  const envServer = buildServer({ config: envConfig, db, google: google.auth });
  const envPost = await envServer.inject({
    method: 'POST',
    url: '/admin/config',
    headers: { cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'geminiLiveModel=gemini-2.5-flash-native-audio-preview-12-2025',
  });
  assert.equal(envPost.statusCode, 303);
  assert.equal(getBrainSettings(db, envConfig).geminiLiveModel, 'gemini-2.5-flash-native-audio-preview-12-2025');
  const envHtml = await envServer.inject({ method: 'GET', url: '/admin?view=settings', headers: { cookie: sessionCookie } });
  assert.ok(envHtml.body.includes('<option value="gemini-2.5-flash-native-audio-preview-12-2025" selected>'));
});

test('AgyCliRunner and DynamicAgentRunner switch live between claude and agy and record usage', async () => {
  const { config, db, dir } = testSetup();
  const fakeBinDir = tempDir('fake-bins-');
  const fakeAgy = writeExecutableScript(
    fakeBinDir,
    'fake-agy',
    `console.log(JSON.stringify({ result: 'Listo con Agy.', total_cost_usd: 0.42, usage: { input_tokens: 100, output_tokens: 50 } }));`,
  );
  const fakeClaude = writeExecutableScript(
    fakeBinDir,
    'fake-claude',
    `console.log(JSON.stringify({ result: 'Listo con Claude.', total_cost_usd: 0.85 }));`,
  );

  const customConfig = {
    ...config,
    agy: { ...config.agy, bin: fakeAgy },
    claude: { ...config.claude, bin: fakeClaude, bare: false },
  };
  const { app } = makeRemoteApp();
  upsertApp(db, app);
  const created = createRequest(db, { appSlug: app.slug, text: 'Cambia el color del botón' });
  assert.ok(created.ok);
  const dummyReq = created.request;

  // Verify AgyCliRunner omits --effort when model already has an effort suffix (e.g. gemini-4-neon-high)
  const agyRunner = new AgyCliRunner(customConfig.agy);
  const agyArgs = agyRunner.args({ cwd: dir, app, request: dummyReq, attempt: 1 });
  assert.ok(agyArgs.includes('--sandbox'));
  assert.ok(agyArgs.includes('accept-edits'));
  assert.ok(agyArgs.includes('--disable-slash-commands'));
  assert.equal(agyArgs[agyArgs.indexOf('--print-timeout') + 1], '15m');
  assert.equal(agyArgs.includes('--effort'), false);
  assert.equal(agyRunner.toSpanishArgs('Done').includes('--effort'), false);

  // Verify AgyCliRunner passes --effort when model has no effort suffix
  const unsuffixedRunner = new AgyCliRunner({ ...customConfig.agy, model: 'gemini-pro-orchestrator', effort: 'high' });
  const unsuffixedArgs = unsuffixedRunner.args({ cwd: dir, app, request: dummyReq, attempt: 1 });
  assert.equal(unsuffixedArgs[unsuffixedArgs.indexOf('--effort') + 1], 'high');
  const unsuffixedEsArgs = unsuffixedRunner.toSpanishArgs('Done');
  assert.equal(unsuffixedEsArgs[unsuffixedEsArgs.indexOf('--effort') + 1], 'low');

  const dynamic = new DynamicAgentRunner(db, customConfig, '', []);

  // Run with agy selected globally
  saveBrainSettings(db, { agent: 'agy', agyModel: 'gemini-4-neon-high' });
  const rAgy = await dynamic.implement({ cwd: dir, app, request: dummyReq, attempt: 1 });
  assert.equal(rAgy.summary, 'Listo con Agy.');

  // Override this app to claude and run again without restart
  saveAppSettingsOverride(db, app.slug, { agent: 'claude', model: 'claude-sonnet-5-5' });
  const rClaude = await dynamic.implement({ cwd: dir, app, request: dummyReq, attempt: 1 });
  assert.equal(rClaude.summary, 'Listo con Claude.');

  const summary = getUsageSummary(db, customConfig);
  assert.equal(summary.monthRuns, 2);
  assert.equal(Number(summary.monthCostUsd.toFixed(2)), 1.27);
});

test('monorepo appDir (TalkBuddy) protects backend/ and app/pubspec.yaml and bumps app/pubspec.yaml on main during build', async () => {
  const { config, db } = testSetup();
  const base = tempDir('talkbuddy-monorepo-');
  const remote = path.join(base, 'remote.git');
  const seed = path.join(base, 'seed');
  fs.mkdirSync(remote);
  sh(remote, 'git', 'init', '--bare', '-q');
  fs.mkdirSync(path.join(seed, 'app', 'lib', 'core'), { recursive: true });
  fs.mkdirSync(path.join(seed, 'backend', 'src'), { recursive: true });
  gitInit(seed);
  fs.writeFileSync(path.join(seed, 'app', 'pubspec.yaml'), 'name: talkbuddy\nversion: 1.0.0+1\n');
  fs.writeFileSync(path.join(seed, 'app', 'lib', 'main.dart'), 'void main() {}\n');
  fs.writeFileSync(path.join(seed, 'app', 'lib', 'core', 'auth.dart'), 'class Auth {}\n');
  fs.writeFileSync(path.join(seed, 'app', 'lib', 'home.dart'), 'String title() => "Hi";\n');
  fs.writeFileSync(path.join(seed, 'backend', 'src', 'server.ts'), 'export const ok = true;\n');
  sh(seed, 'git', 'add', '-A');
  sh(seed, 'git', 'commit', '-q', '-m', 'init');
  sh(seed, 'git', 'remote', 'add', 'origin', remote);
  sh(seed, 'git', 'push', '-q', 'origin', 'main');

  // Diff gate blocks backend/ and app/pubspec.yaml even when allowedPaths is app/lib/
  fs.writeFileSync(path.join(seed, 'backend', 'src', 'server.ts'), 'export const ok = false;\n');
  const badDiff = await checkDiff(seed, gateRules(TALK_BUDDY, false));
  assert.equal(badDiff.ok, false);
  sh(seed, 'git', 'reset', '--hard', 'HEAD');

  const monoApp = {
    ...TALK_BUDDY,
    repoUrl: remote,
    prepareCmd: '',
    testCmd: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'pubspec.yaml\')) process.exit(1);"',
    buildCmd:
      'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'build/app/outputs/flutter-apk\', {recursive:true}); fs.writeFileSync(\'build/app/outputs/flutter-apk/app-release.apk\', \'APK\');"',
  };
  upsertApp(db, monoApp);

  const created = createRequest(db, { appSlug: monoApp.slug, text: 'Cambiar el título de inicio' });
  assert.ok(created.ok);

  const runner = {
    implement: async ({ cwd }: { cwd: string }) => {
      fs.writeFileSync(path.join(cwd, 'app', 'lib', 'home.dart'), 'String title() => "Hola";\n');
      return { summary: 'Cambiamos el título de inicio en la app.' };
    },
    toSpanish: async (t: string) => t,
  };

  await processRequest({ db, config, runner, sandbox: new DirectSandbox() }, created.request);

  const done = getRequest(db, created.request.id)!;
  assert.equal(done.status, 'built');
  const bumpedPubspec = sh(remote, 'git', 'show', 'main:app/pubspec.yaml');
  assert.ok(bumpedPubspec.includes('version: 1.0.0+2'));
});
