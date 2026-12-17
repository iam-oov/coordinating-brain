import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { Db } from '../src/db.ts';
import type { App, Request } from '../src/store.ts';
import {
  INTERRUPTED_REASON,
  claimNextApproved,
  createRequest,
  createRevertRequest,
  discardRequestById,
  forceRequest,
  getRequest,
  latestBuild,
  recordPushedSha,
  recoverStuckRequests,
  saveBrainSettings,
} from '../src/store.ts';
import { AbortedError } from '../src/worker/exec.ts';
import { failureSignature, looksEnglish, processRequest, withoutInfoLines } from '../src/worker/pipeline.ts';
import type { AgentRunner, ImplementInput, ImplementOutput } from '../src/worker/runner.ts';
import { DirectSandbox } from '../src/worker/sandbox.ts';
import type { TestSandbox } from '../src/worker/sandbox.ts';
import { ALLOWED_EMAIL, makeRemoteApp, pushToRemote, registerApp, remoteBranches, remoteState, sh, testSetup } from './helpers.ts';

/** Stands in for Claude: each attempt runs the next scripted step. */
class FakeRunner implements AgentRunner {
  readonly steps: ((input: ImplementInput) => ImplementOutput)[];
  readonly calls: ImplementInput[] = [];
  readonly translations: string[] = [];
  spanish: (text: string) => string = (text) => text;
  constructor(steps: ((input: ImplementInput) => ImplementOutput)[]) {
    this.steps = steps;
  }
  async implement(input: ImplementInput): Promise<ImplementOutput> {
    this.calls.push(input);
    const step = this.steps[Math.min(this.calls.length - 1, this.steps.length - 1)];
    return step(input);
  }
  async toSpanish(text: string): Promise<string> {
    this.translations.push(text);
    return this.spanish(text);
  }
}

const write = (cwd: string, file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
};

function queueAndClaim(db: Db, slug: string, text: string, forced = false): Request {
  const created = createRequest(db, { appSlug: slug, text, authorEmail: ALLOWED_EMAIL, authorName: 'Osvaldo', forced });
  assert.ok(created.ok);
  return claimNextApproved(db)!;
}

function setup(text = 'Agregar una pantalla de bienvenida al iniciar', forced = false) {
  const { config, db } = testSetup();
  const { remote, app } = makeRemoteApp();
  registerApp(db, app);
  return { config, db, remote, app, req: queueAndClaim(db, app.slug, text, forced) };
}

const writes = (files: Record<string, string>, summary = 'ok') => ({ cwd }: ImplementInput): ImplementOutput => {
  for (const [file, content] of Object.entries(files)) write(cwd, file, content);
  return { summary };
};

async function run(s: ReturnType<typeof setup>, runner: AgentRunner, req: Request = s.req, sandbox: TestSandbox = new DirectSandbox()) {
  await processRequest({ db: s.db, config: s.config, runner, sandbox }, req);
  return getRequest(s.db, req.id)!;
}

test('happy path: lands directly on main and publishes APK under apks/<slug>/', async () => {
  const s = setup();
  const runner = new FakeRunner([writes({ 'lib/welcome.dart': 'String welcome() => "Bienvenido";\n' }, 'Agregué la pantalla de bienvenida.')]);
  const r = await run(s, runner);
  assert.equal(r.status, 'built', r.log);
  assert.equal(r.reason, 'Agregué la pantalla de bienvenida.');

  assert.deepEqual(remoteBranches(s.remote), ['main']);
  const state = remoteState(s.remote, 'main');
  assert.match(state.subject, /^feat\(brain\): Agregar una pantalla de bienvenida/);
  assert.ok(state.files.includes('lib/welcome.dart'));
  // Only the version line changes; the blank line and the rest are kept.
  assert.equal(state.pubspec, 'name: demo\nversion: 1.0.0+2\n\nenvironment:\n  sdk: ^3.0.0\n');
  assert.equal(r.pushedSha, sh(s.remote, 'git', 'rev-parse', 'main'));

  const b = latestBuild(s.db, s.app.slug)!;
  assert.equal(b.versionCode, 2);
  assert.equal(b.apkFile, `demo-v2-${r.pushedSha!.slice(0, 7)}.apk`);
  assert.ok(fs.existsSync(path.join(s.config.apksDir, s.app.slug, b.apkFile)));
  assert.equal(fs.readdirSync(s.config.workDir).length, 0);
  assert.equal(runner.calls[0].request.text, 'Agregar una pantalla de bienvenida al iniciar');
  // The public commit names the request, never its author.
  assert.doesNotMatch(sh(s.remote, 'git', 'log', '-1', '--format=%B', 'main'), /osvaldo/i);
});

test('the AI refuses: discarded, nothing pushed', async () => {
  const s = setup();
  const before = remoteState(s.remote).log.length;
  const r = await run(s, new FakeRunner([() => ({ refused: 'No tiene relación con la app.', summary: '' })]));
  assert.equal(r.status, 'discarded');
  assert.match(r.reason ?? '', /No tiene relación/);
  assert.equal(remoteState(s.remote).log.length, before);
  assert.equal(latestBuild(s.db, s.app.slug), null);
});

test('gate violations are undone and retried; if they persist, nothing is pushed', async () => {
  const s = setup();
  const runner = new FakeRunner([
    ({ cwd }) => {
      write(cwd, 'android/app/build.gradle.kts', 'evil');
      return { summary: 'x' };
    },
  ]);
  const r = await run(s, runner);
  assert.equal(r.status, 'failed');
  assert.equal(runner.calls.length, 2);
  assert.match(runner.calls[1].feedback ?? '', /archivo protegido/);
  assert.ok(!remoteState(s.remote).files.includes('android/app/build.gradle.kts'));
});

test('failing tests are fed back to the AI, which fixes them on the next attempt', async () => {
  const s = setup();
  const runner = new FakeRunner([
    ({ cwd }) => {
      write(cwd, 'lib/feature.dart', '// BROKEN\n');
      return { summary: 'primer intento' };
    },
    ({ cwd }) => {
      write(cwd, 'lib/feature.dart', '// fixed\n');
      return { summary: 'Corregido.' };
    },
  ]);
  const r = await run(s, runner);
  assert.equal(r.status, 'built', r.log);
  assert.equal(runner.calls.length, 2);
  assert.match(runner.calls[1].feedback ?? '', /Pruebas failed/);
  assert.match(r.log, /Pruebas fallaron/);
});

test('no file changed on every attempt: failed', async () => {
  const s = setup();
  const runner = new FakeRunner([() => ({ summary: 'nada' })]);
  const r = await run(s, runner);
  assert.equal(r.status, 'failed');
  assert.match(runner.calls[1].feedback ?? '', /did not change any file/);
});

test('if main moved meanwhile, the local commit is rebased and verified before pushing', async () => {
  const s = setup();
  const runner = new FakeRunner([
    ({ cwd }) => {
      pushToRemote(s.remote, 'main', { 'lib/other.dart': '// parallel\n' }, 'parallel change');
      write(cwd, 'lib/welcome.dart', 'String w() => "hola";\n');
      return { summary: 'ok' };
    },
  ]);
  const r = await run(s, runner);
  assert.equal(r.status, 'built', r.log);
  assert.match(r.log, /rebase del commit local/);
  const log = remoteState(s.remote, 'main').log;
  assert.match(log[0], /^feat\(brain\)/);
  assert.equal(log[1], 'parallel change');
});

test('revert undoes a change on main with a new commit and a new APK', async () => {
  const s = setup();
  await run(s, new FakeRunner([writes({ 'lib/welcome.dart': 'String w() => "hola";\n' })]));
  const first = latestBuild(s.db, s.app.slug)!;
  const revert = createRevertRequest(s.db, first);
  const claimed = claimNextApproved(s.db)!;
  assert.equal(claimed.id, revert.id);
  const r = await run(s, new FakeRunner([]), claimed);
  assert.equal(r.status, 'built', r.log);

  const state = remoteState(s.remote, 'main');
  assert.match(state.subject, /^revert: Revertir build v2/);
  assert.ok(!state.files.includes('lib/welcome.dart'));
  assert.match(state.pubspec, /version: 1\.0\.0\+3/);
  assert.equal(latestBuild(s.db, s.app.slug)!.versionCode, 3);
  assert.ok(state.log.some((l) => l.startsWith('feat(brain)')));
});

test('a crash inside the runner fails the request without publishing', async () => {
  const s = setup();
  const runner: AgentRunner = {
    implement: async () => {
      throw new Error('Claude Code falló (error_max_budget_usd)');
    },
    toSpanish: async (text) => text,
  };
  const r = await run(s, runner);
  assert.equal(r.status, 'failed');
  assert.match(r.reason ?? '', /error_max_budget_usd/);
  assert.equal(latestBuild(s.db, s.app.slug), null);
});

test('the build must produce the APK file', async () => {
  const s = setup();
  const app: App = { ...s.app, buildCmd: 'true' };
  registerApp(s.db, app);
  const r = await run(
    s,
    new FakeRunner([
      ({ cwd }) => {
        write(cwd, 'lib/x.dart', '// x\n');
        return { summary: 'ok' };
      },
    ]),
  );
  assert.equal(r.status, 'failed');
});

test('the protected core cannot be changed unless forced: undone, fed back, nothing pushed', async () => {
  const s = setup('Quitar el inicio de sesión con Google de la app');
  const runner = new FakeRunner([writes({ 'lib/core/auth.dart': 'const signIn = false;\n' })]);
  const r = await run(s, runner);
  assert.equal(r.status, 'failed');
  assert.match(runner.calls[1].feedback ?? '', /lib\/core\/auth\.dart: núcleo protegido/);
  assert.equal(remoteState(s.remote).read('lib/core/auth.dart'), 'const signIn = true;\n');
});

test('a request picked up again after a restart republishes without calling the AI', async () => {
  const s = setup();
  await run(s, new FakeRunner([writes({ 'lib/welcome.dart': '// hola\n' })]));
  s.db.prepare('DELETE FROM builds').run();
  s.db.prepare(`UPDATE requests SET status = 'running' WHERE id = ?`).run(s.req.id);
  const runner = new FakeRunner([]);
  const r = await run(s, runner, getRequest(s.db, s.req.id)!);
  assert.equal(r.status, 'built', r.log);
  assert.equal(runner.calls.length, 0);
  assert.equal(latestBuild(s.db, s.app.slug)!.commitSha, r.pushedSha);
});

const ENGLISH = 'I changed the app to white tones: white backgrounds and top bar, with soft gray accents. It stays light even when your phone is in dark mode.';
const SPANISH = 'Ahora la app usa tonos blancos: fondos y barra superior blancos, con acentos grises suaves. Se ve clara aunque tu teléfono esté en modo oscuro.';
const FALLBACK = 'Aplicamos tu idea en la app.';

test('summary language: English is detected, Spanish and short replies are not', () => {
  assert.equal(looksEnglish(ENGLISH), true);
  assert.equal(looksEnglish('Now the home screen shows the engine temperature.'), true);
  assert.equal(looksEnglish(SPANISH), false);
  assert.equal(looksEnglish('Agregué un botón de micrófono al buzón; el dictado termina tras 2 segundos de silencio.'), false);
  assert.equal(looksEnglish('Ahora el log tiene un switch de dark mode.'), false);
  assert.equal(looksEnglish('Listo.'), false);
  assert.equal(looksEnglish(''), false);
});

test('an English summary is replaced by the Spanish follow-up, asked once for the attempt that passed', async () => {
  const s = setup();
  const runner = new FakeRunner([
    writes({ 'lib/feature.dart': '// BROKEN\n' }, 'First try in English, it is broken.'),
    writes({ 'lib/feature.dart': '// fixed\n' }, ENGLISH),
  ]);
  runner.spanish = () => SPANISH;
  const r = await run(s, runner);
  assert.equal(r.status, 'built', r.log);
  assert.equal(r.reason, SPANISH);
  assert.deepEqual(runner.translations, [ENGLISH]);
  assert.match(r.log, /El resumen de la IA vino en inglés/);
  assert.match(sh(s.remote, 'git', 'log', '-1', '--format=%B', 'main'), /Ahora la app usa tonos blancos/);
});

test('a Spanish summary passes untouched, without a follow-up', async () => {
  const s = setup();
  const runner = new FakeRunner([writes({ 'lib/feature.dart': '// ok\n' }, SPANISH)]);
  const r = await run(s, runner);
  assert.equal(r.status, 'built', r.log);
  assert.equal(r.reason, SPANISH);
  assert.deepEqual(runner.translations, []);
});

test('a summary still not in Spanish after the follow-up falls back to a fixed sentence; the build never fails for it', async () => {
  for (const spanish of [() => ENGLISH, () => '', () => { throw new Error('Claude Code falló (error_max_budget_usd)'); }]) {
    const s = setup();
    const runner = new FakeRunner([writes({ 'lib/feature.dart': '// ok\n' }, ENGLISH)]);
    runner.spanish = spanish;
    const r = await run(s, runner);
    assert.equal(r.status, 'built', r.log);
    assert.equal(r.reason, FALLBACK);
    assert.equal(runner.translations.length, 1);
    assert.match(r.log, /se usa un texto fijo/);
  }
});

test('verification output drops analyzer info lines so the real errors reach the log and the AI', () => {
  const out = [
    '   info • deprecated import • test/a.dart:1:1 • deprecated_member_use',
    "  error • The method 'listen' isn't defined • lib/core/mic.dart:12:5 • undefined_method",
    '   info • deprecated import • test/b.dart:1:1 • deprecated_member_use',
    '3 issues found.',
  ].join('\n');
  const kept = withoutInfoLines(out);
  assert.match(kept, /error • The method 'listen'/);
  assert.doesNotMatch(kept, /deprecated_member_use/);
  assert.match(kept, /2 avisos "info" omitidos/);
  assert.equal(withoutInfoLines('All tests passed!'), 'All tests passed!');
});

test('forced: edits to pubspec.lock are dropped before the gate and protected core + pubspec.yaml publish directly to main', async () => {
  const s = setup('Agregar un botón de micrófono en el buzón');
  pushToRemote(s.remote, 'main', { 'pubspec.lock': 'packages: {}\n' });
  const events: Array<{ event: string; reason: string }> = [];
  const fakePush = {
    enabled: true,
    clientConfig: () => null,
    async notifyRequestEvent(input: { event: string; reason: string }) {
      events.push({ event: input.event, reason: input.reason });
      return { sent: 1 };
    },
  };

  // First attempt is refused by AI for touching core -> discarded AND push is notified
  await processRequest(
    { db: s.db, config: s.config, runner: new FakeRunner([() => ({ refused: 'Toca el núcleo.', summary: '' })]), sandbox: new DirectSandbox(), push: fakePush },
    s.req,
  );
  const discarded = getRequest(s.db, s.req.id)!;
  assert.equal(discarded.status, 'discarded');
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'discarded');

  // Force unlocks core, pubspec.yaml, and AndroidManifest.xml and publishes directly to main
  assert.ok(forceRequest(s.db, s.req.id));
  const claimed = claimNextApproved(s.db)!;
  assert.equal(claimed.forced, true);
  await processRequest(
    {
      db: s.db,
      config: s.config,
      runner: new FakeRunner([
        writes(
          {
            'lib/core/auth.dart': 'const signIn = true;\nconst label = "ok";\n',
            'pubspec.yaml': 'name: demo\nversion: 1.0.0+1\n\nenvironment:\n  sdk: ^3.0.0\ndependencies:\n  speech_to_text: ^7.0.0\n',
            'pubspec.lock': `sha256: "${'ab'.repeat(40)}"\n`,
          },
          'Actualicé el botón del buzón.',
        ),
      ]),
      sandbox: new DirectSandbox(),
      push: fakePush,
    },
    claimed,
  );
  const built = getRequest(s.db, s.req.id)!;
  assert.equal(built.status, 'built', built.log);
  assert.equal(events[1].event, 'built');
  const main = remoteState(s.remote, 'main');
  assert.match(main.read('lib/core/auth.dart'), /label = "ok"/);
  assert.match(main.pubspec, /speech_to_text/);
  assert.match(main.pubspec, /version: 1\.0\.0\+2/);
  assert.equal(main.read('pubspec.lock'), 'packages: {}\n');
  assert.deepEqual(remoteBranches(s.remote), ['main']);
});

test('recoverStuckRequests re-queues pushed requests and fails unpushed in-flight requests', () => {
  const s = setup('Solicitud interrumpida sin push');
  const pushed = queueAndClaim(s.db, s.app.slug, 'Solicitud ya subida a main');
  recordPushedSha(s.db, pushed.id, 'abcdef1234567890');
  const queued = createRequest(s.db, { appSlug: s.app.slug, text: 'Solicitud esperando en cola' });
  assert.ok(queued.ok);

  const recovered = recoverStuckRequests(s.db, 123456);
  assert.deepEqual(recovered, { requeued: 1, failed: 1 });

  const unpushedRow = getRequest(s.db, s.req.id)!;
  assert.equal(unpushedRow.status, 'failed');
  assert.equal(unpushedRow.reason, INTERRUPTED_REASON);
  assert.equal(unpushedRow.finishedAt, 123456);
  assert.match(unpushedRow.log, /Interrumpida por reinicio del servidor/);

  const pushedRow = getRequest(s.db, pushed.id)!;
  assert.equal(pushedRow.status, 'approved');
  assert.equal(pushedRow.startedAt, null);
  assert.equal(pushedRow.pushedSha, 'abcdef1234567890');

  const queuedRow = getRequest(s.db, queued.request.id)!;
  assert.equal(queuedRow.status, 'approved');
});

test('failureSignature normalizes paths, line numbers, ANSI codes, and durations', () => {
  const a = failureSignature(
    'Pruebas',
    '\x1b[31m  error • The function \'foo\' isn\'t defined • /var/lib/cb-sandbox/111/lib/a.dart:12:5 • undefined_function\x1b[0m\n   info • unused • lib/a.dart:1:1 • unused_import',
  );
  const b = failureSignature(
    'Pruebas',
    "  error • The function 'foo' isn't defined • /var/lib/cb-sandbox/999/lib/a.dart:48:9 • undefined_function",
  );
  const c = failureSignature(
    'Pruebas',
    "  error • The function 'bar' isn't defined • /var/lib/cb-sandbox/999/lib/a.dart:48:9 • undefined_function",
  );
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('repeated verification error short-circuits before attempt 3, while distinct errors use all attempts', async () => {
  // With maxAttempts=3, repeating the same error on attempts 1 and 2 must stop without running attempt 3
  const s1 = setup('Cambiar texto del encabezado');
  saveBrainSettings(s1.db, { maxAttempts: 3 });
  let sandboxCalls1 = 0;
  const repeatedSandbox: TestSandbox = {
    async run() {
      sandboxCalls1++;
      return {
        code: 1,
        output: `  error • The function 'missingFn' isn't defined • /var/lib/cb-sandbox/${sandboxCalls1}/lib/a.dart:${sandboxCalls1 * 10}:5 • undefined_function`,
        timedOut: false,
        aborted: false,
      };
    },
  };
  const runner1 = new FakeRunner([writes({ 'lib/a.dart': 'const x = 1;\n' })]);
  const r1 = await run(s1, runner1, s1.req, repeatedSandbox);
  assert.equal(r1.status, 'failed');
  assert.equal(runner1.calls.length, 2);
  assert.match(r1.reason ?? '', /mismo error/);
  assert.match(r1.log, /Error repetido en intentos consecutivos/);

  // With distinct errors on attempts 1 and 2, attempt 3 still runs and succeeds
  const s2 = setup('Cambiar texto del encabezado');
  saveBrainSettings(s2.db, { maxAttempts: 3 });
  let sandboxCalls2 = 0;
  const distinctSandbox: TestSandbox = {
    async run() {
      sandboxCalls2++;
      if (sandboxCalls2 === 1) {
        return { code: 1, output: "  error • The function 'foo' isn't defined • lib/a.dart:10:5 • undefined_function", timedOut: false, aborted: false };
      }
      if (sandboxCalls2 === 2) {
        return { code: 1, output: "  error • Missing required argument 'bar' • lib/a.dart:12:5 • missing_required_argument", timedOut: false, aborted: false };
      }
      return { code: 0, output: 'All tests passed!', timedOut: false, aborted: false };
    },
  };
  const runner2 = new FakeRunner([
    writes({ 'lib/a.dart': 'const x = 1;\n' }, 'Listo.'),
    writes({ 'lib/a.dart': 'const x = 2;\n' }, 'Listo.'),
    writes({ 'lib/a.dart': 'const x = 3;\n' }, 'Listo.'),
  ]);
  const r2 = await run(s2, runner2, s2.req, distinctSandbox);
  assert.equal(r2.status, 'built', r2.log);
  assert.equal(runner2.calls.length, 3);
});

test('aborting an active request stops retries, preserves discarded status, skips push and FCM', async () => {
  const s = setup('Agregar modo compacto');
  const events: string[] = [];
  const fakePush = {
    enabled: true,
    clientConfig: () => null,
    async notifyRequestEvent(input: { event: string }) {
      events.push(input.event);
      return { sent: 1 };
    },
  };
  const controller = new AbortController();
  let calls = 0;
  const runner: AgentRunner = {
    async implement(input) {
      calls++;
      assert.ok(input.signal);
      // Simulate owner cancelling while agent is running
      discardRequestById(s.db, s.req.id, 'Cancelada por el dueño.');
      controller.abort({ kind: 'cancel', reason: 'Cancelada por el dueño.' });
      throw new AbortedError();
    },
    async toSpanish(text) {
      return text;
    },
  };

  await processRequest({ db: s.db, config: s.config, runner, sandbox: new DirectSandbox(), push: fakePush }, s.req, {
    signal: controller.signal,
  });

  const done = getRequest(s.db, s.req.id)!;
  assert.equal(calls, 1);
  assert.equal(done.status, 'discarded');
  assert.equal(done.reason, 'Cancelada por el dueño.');
  assert.match(done.log, /Ejecución detenida tras cancelación/);
  assert.equal(events.length, 0);
  assert.equal(latestBuild(s.db, s.app.slug), null);
});

test('shutdown abort marks unpushed request failed without ringing FCM', async () => {
  const s = setup('Cambiar colores de tarjetas');
  const events: string[] = [];
  const fakePush = {
    enabled: true,
    clientConfig: () => null,
    async notifyRequestEvent(input: { event: string }) {
      events.push(input.event);
      return { sent: 1 };
    },
  };
  const controller = new AbortController();
  const runner: AgentRunner = {
    async implement() {
      controller.abort({ kind: 'shutdown', reason: INTERRUPTED_REASON });
      throw new AbortedError();
    },
    async toSpanish(text) {
      return text;
    },
  };

  await processRequest({ db: s.db, config: s.config, runner, sandbox: new DirectSandbox(), push: fakePush }, s.req, {
    signal: controller.signal,
  });

  const done = getRequest(s.db, s.req.id)!;
  assert.equal(done.status, 'failed');
  assert.equal(done.reason, INTERRUPTED_REASON);
  assert.equal(events.length, 0);
});

test('cancelling right before git push prevents pushing to origin/main', async () => {
  const s = setup('Agregar texto de ayuda');
  const beforeLogLen = remoteState(s.remote).log.length;
  const sandbox: TestSandbox = {
    async run(cwd, cmd, timeoutMs, signal) {
      const r = await new DirectSandbox().run(cwd, cmd, timeoutMs, signal);
      // Cancel in DB right as tests finish, before commitPushPublish pushes
      discardRequestById(s.db, s.req.id, 'Cancelada justo antes del push.');
      return r;
    },
  };

  await processRequest(
    {
      db: s.db,
      config: s.config,
      runner: new FakeRunner([writes({ 'lib/help.dart': 'const help = "ok";\n' }, 'Agregué ayuda.')]),
      sandbox,
    },
    s.req,
  );

  const done = getRequest(s.db, s.req.id)!;
  assert.equal(done.status, 'discarded');
  assert.equal(done.pushedSha, null);
  assert.equal(remoteState(s.remote).log.length, beforeLogLen);
  assert.equal(latestBuild(s.db, s.app.slug), null);
});
