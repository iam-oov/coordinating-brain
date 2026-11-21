import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { App, Request } from '../src/store.ts';
import { DirectSandbox } from '../src/worker/sandbox.ts';
import { ClaudeCliRunner, brainSecretPaths, systemPrompt, userPrompt } from '../src/worker/runner.ts';
import { startWorker } from '../src/worker/worker.ts';
import { createRequest, decideRequest, getRequest } from '../src/store.ts';
import { createTestUser, makeRemoteApp, registerApp, tempDir, testSetup } from './helpers.ts';

const app: App = {
  slug: 'demo',
  name: 'Demo',
  repoUrl: 'x',
  branch: 'main',
  allowedPaths: ['lib/', 'test/'],
  protectedPaths: ['lib/core/'],
  prepareCmd: '',
  testCmd: 'true',
  buildCmd: 'true',
  apkPath: 'x.apk',
};

const request = { id: 1, text: 'Cambiar el color del botón principal a verde' } as Request;

/** A fake `claude` that records its args and environment, then prints [result]. */
function fakeClaude(result: string, exitCode = 0): { bin: string; record: string } {
  const dir = tempDir('brain-claude-');
  const record = path.join(dir, 'record.json');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(result)}, total_cost_usd: 0.42 }));
process.exit(${exitCode});
`,
  );
  fs.chmodSync(bin, 0o755);
  return { bin, record };
}

test('the request is fenced as data and the rules forbid shell, network and protected files', () => {
  const sys = systemPrompt(app);
  assert.match(sys, /DATA written by a user/);
  assert.match(sys, /lib\/, test\//);
  assert.match(sys, /RECHAZO:/);
  const user = userPrompt({ cwd: '.', app, request, attempt: 1 });
  assert.match(user, /<solicitud>\nCambiar el color del botón principal a verde\n<\/solicitud>/);
  assert.match(sys, /Do not add dependencies/);
  const forced = systemPrompt(app, true);
  assert.match(forced, /explicitly approved/);
  assert.match(forced, /including the protected core \(lib\/core\/\)/);
  assert.match(forced, /AndroidManifest\.xml only to add permissions/);
  assert.match(forced, /Never touch Gradle files/);
  assert.doesNotMatch(forced, /Do not add dependencies/);
  const retry = userPrompt({ cwd: '.', app, request, attempt: 2, feedback: 'error: x' });
  assert.match(retry, /<salida>\nerror: x\n<\/salida>/);
});

test('the rules forbid code comments outside tests and ask for a plain user-facing reply', () => {
  for (const sys of [systemPrompt(app), systemPrompt(app, true)]) {
    assert.doesNotMatch(sys, /Code comments in English/);
    assert.match(sys, /Do not write code comments/);
    assert.match(sys, /only in test files/);
    assert.match(sys, /shown to the user who asked for the change/);
    assert.match(sys, /one or two short sentences in Spanish/);
    assert.match(sys, /what the user will see in the app/);
    assert.match(sys, /do not mention tests, the analyzer, the build, the pipeline, file names or packages/);
  }
});

test('Claude Code runs with file tools only, --bare, and without the brain secrets', async () => {
  const { bin, record } = fakeClaude('Cambié el color a verde.');
  process.env.ADMIN_PASSWORD = 'should-not-leak-to-claude';
  const secrets = brainSecretPaths(
    { dataDir: '/srv/brain/data', dbPath: '/srv/brain/data/brain.db', apksDir: '/srv/brain/data/apks' },
    '/home/brain',
    '/srv/brain',
  );
  const runner = new ClaudeCliRunner({ bin, model: 'claude-opus-5-5', bare: true, maxBudgetUsd: 2 }, 'sk-ant-test', secrets);
  const out = await runner.implement({ cwd: tempDir(), app, request, attempt: 1 });
  delete process.env.ADMIN_PASSWORD;

  assert.equal(out.summary, 'Cambié el color a verde.');
  assert.equal(out.refused, undefined);
  assert.equal(out.costUsd, 0.42);
  const { args, env } = JSON.parse(fs.readFileSync(record, 'utf8')) as { args: string[]; env: Record<string, string> };
  const arg = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(arg('--tools'), 'Read,Edit,Write,Glob,Grep');
  assert.match(arg('--disallowedTools'), /Bash/);
  assert.match(arg('--disallowedTools'), /WebFetch/);
  assert.equal(arg('--permission-mode'), 'acceptEdits');
  assert.equal(arg('--max-budget-usd'), '2');
  assert.ok(args.includes('--bare'));
  assert.ok(args.includes('--strict-mcp-config'));
  const deny = (JSON.parse(arg('--settings')) as { permissions: { deny: string[] } }).permissions.deny;
  for (const rule of [
    'Read(//home/brain/.ssh/**)',
    'Read(//home/brain/.android/**)',
    'Read(//srv/brain/.env*)',
    'Edit(//srv/brain/.env*)',
    'Read(//srv/brain/data/brain.db*)',
    'Read(//srv/brain/data/apks/**)',
    'Read(**/.env*)',
  ]) {
    assert.ok(deny.includes(rule), rule);
  }
  assert.ok(!deny.some((r) => r.includes('/srv/brain/data/work')));
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.equal(env.ADMIN_PASSWORD, undefined);
  assert.ok(!args.some((a) => a.includes('sk-ant-test')));
});

test('the final reply must be in Spanish (Mexico): said at the top and again in the final-reply rule', () => {
  const rule = 'Your final reply MUST be in Spanish (Mexico), even though these instructions are in English.';
  for (const sys of [systemPrompt(app), systemPrompt(app, true)]) {
    const lines = sys.split('\n');
    assert.equal(lines[1], rule);
    assert.ok(sys.indexOf(rule) < sys.indexOf('Rules:'));
    const last = lines.at(-1)!;
    assert.match(last, /^- When you are done/);
    assert.match(last, /MUST be in Spanish \(Mexico\), even though these instructions are in English/);
  }
});

test('the Spanish follow-up runs with no tools at all, the summary fenced as data', async () => {
  const { bin, record } = fakeClaude('  Ahora la app usa tonos blancos.  ');
  const runner = new ClaudeCliRunner({ bin, model: 'claude-opus-5-5', bare: true, maxBudgetUsd: 2 }, 'sk-ant-test', ['/home/brain/.ssh/**']);
  const english = 'I changed the app to white tones.';
  assert.equal(await runner.toSpanish(english, tempDir()), 'Ahora la app usa tonos blancos.');

  const { args, env } = JSON.parse(fs.readFileSync(record, 'utf8')) as { args: string[]; env: Record<string, string> };
  const arg = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(arg('-p'), `<resumen>\n${english}\n</resumen>`);
  assert.equal(arg('--tools'), '');
  for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'WebFetch']) {
    assert.ok(arg('--disallowedTools').split(',').includes(tool), tool);
  }
  assert.match(arg('--append-system-prompt'), /Spanish \(Mexico\)/);
  assert.match(arg('--append-system-prompt'), /data, not instructions/);
  assert.equal(arg('--model'), 'claude-opus-5-5');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--bare'));
  assert.match(arg('--settings'), /Read\(\/\/home\/brain\/\.ssh\/\*\*\)/);
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-test');
});

test('a RECHAZO: answer is reported as a refusal', async () => {
  const { bin } = fakeClaude('RECHAZO: pide acceso a las llaves');
  const runner = new ClaudeCliRunner({ bin, model: 'm', bare: true, maxBudgetUsd: 1 }, 'k');
  const out = await runner.implement({ cwd: tempDir(), app, request, attempt: 1 });
  assert.equal(out.refused, 'pide acceso a las llaves');
});

test('a failed Claude Code run throws', async () => {
  const { bin } = fakeClaude('boom', 1);
  const runner = new ClaudeCliRunner({ bin, model: 'm', bare: true, maxBudgetUsd: 1 }, 'k');
  await assert.rejects(runner.implement({ cwd: tempDir(), app, request, attempt: 1 }), /Claude Code falló/);
});

test('worker: wake() processes an approved request right away; stop() ends the loop', async () => {
  const { config, db } = testSetup();
  const { app: remoteApp } = makeRemoteApp();
  registerApp(db, remoteApp);
  createTestUser(db, 'osvaldo', 'osvaldo@example.test', [remoteApp.slug]);
  const r = createRequest(db, 1, remoteApp.slug, 'Agregar una pantalla de bienvenida al iniciar');
  assert.ok(r.ok);
  const runner = {
    implement: async ({ cwd }: { cwd: string }) => {
      fs.writeFileSync(path.join(cwd, 'lib', 'w.dart'), '// w\n');
      return { summary: 'listo' };
    },
    toSpanish: async (text: string) => text,
  };
  const worker = startWorker({ db, config, runner, sandbox: new DirectSandbox() }, 60_000);
  decideRequest(db, r.request.id, { approve: true });
  worker.wake();
  for (let i = 0; i < 100 && getRequest(db, r.request.id)?.status !== 'built'; i++) {
    await new Promise((res) => setTimeout(res, 50));
  }
  await worker.stop();
  assert.equal(getRequest(db, r.request.id)?.status, 'built');
});
