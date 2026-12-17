import fs from 'node:fs';
import path from 'node:path';

import type { Config } from '../config.ts';
import { DEFAULT_MAX_ATTEMPTS } from '../config.ts';
import type { Db } from '../db.ts';
import type { GitHubClient } from '../github.ts';
import { extractClosedIssueNumbers } from '../github.ts';
import type { PushNotifier } from '../push/fcm.ts';
import type { App, Request } from '../store.ts';
import {
  addBuild,
  appendLog,
  buildForRequest,
  completeIssueRequestsForCommit,
  finishRequest,
  getApp,
  getBrainSettings,
  getRequest,
  maxVersionCode,
  recordPushedSha,
} from '../store.ts';
import { checkDiff, gateRules } from './diffGate.ts';
import { AbortedError, git, gitWithSignal, run, runShell, tail, throwIfAborted } from './exec.ts';
import type { AgentRunner } from './runner.ts';
import type { TestSandbox } from './sandbox.ts';

export const MAX_ATTEMPTS = DEFAULT_MAX_ATTEMPTS;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

export interface AbortCause {
  kind: 'cancel' | 'shutdown';
  reason: string;
}

export interface PipelineDeps {
  db: Db;
  config: Config;
  runner: AgentRunner;
  sandbox: TestSandbox;
  push?: PushNotifier;
  github?: GitHubClient;
}

class Stop extends Error {
  readonly status: 'failed' | 'discarded';
  constructor(status: 'failed' | 'discarded', reason: string) {
    super(reason);
    this.status = status;
  }
}

interface Job {
  deps: PipelineDeps;
  app: App;
  req: Request;
  dir: string;
  signal?: AbortSignal;
  log: (line: string) => void;
  assertActive: () => void;
}

function parseAbortCause(reason: unknown): AbortCause | null {
  if (!reason || typeof reason !== 'object') return null;
  const r = reason as Partial<AbortCause>;
  if ((r.kind === 'cancel' || r.kind === 'shutdown') && typeof r.reason === 'string') {
    return { kind: r.kind, reason: r.reason };
  }
  return null;
}

export async function processRequest(
  deps: PipelineDeps,
  req: Request,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  const { db, config } = deps;
  const signal = opts?.signal;
  const log = (line: string) => appendLog(db, req.id, line);
  const app = getApp(db, req.appSlug);
  const dir = path.join(config.workDir, `${req.appSlug}-${req.id}`);
  const assertActive = () => {
    throwIfAborted(signal);
    const current = getRequest(db, req.id);
    if (current && current.status === 'discarded') throw new AbortedError();
  };

  try {
    assertActive();
    if (!app) throw new Stop('failed', `La app ${req.appSlug} ya no existe.`);
    const job: Job = { deps, app, req, dir, signal, log, assertActive };
    fs.mkdirSync(config.workDir, { recursive: true });
    fs.rmSync(dir, { recursive: true, force: true });
    log(`Clonando ${app.repoUrl} (${app.branch})`);
    await gitWithSignal(config.workDir, signal, 'clone', '--branch', app.branch, '--single-branch', app.repoUrl, dir);
    await gitWithSignal(dir, signal, 'config', 'user.name', config.gitAuthorName);
    await gitWithSignal(dir, signal, 'config', 'user.email', config.gitAuthorEmail);

    let summary = req.reason || 'Cambio implementado.';
    if (req.kind === 'sync_build') {
      if (!req.pushedSha) throw new Stop('failed', 'Falta el commit SHA para compilar desde main.');
      summary = await syncBuildFromMain(job, req.pushedSha);
    } else if (req.pushedSha) {
      await resumePublished(job, req.pushedSha);
    } else {
      summary = await implementAndPublish(job);
    }

    const updated = finishRequest(db, req.id, 'built', summary);
    if (updated) {
      const built = buildForRequest(db, req.id);
      if (req.kind === 'change' && req.issueNumber && deps.github?.enabled) {
        const shaNote = built ? ` (${built.commitSha.slice(0, 7)}, APK v${built.versionCode})` : '';
        try {
          await deps.github.markHandledByCerebro(
            app.repoUrl,
            req.issueNumber,
            `Implementada y publicada directamente por Cerebro${shaNote}.\n\n${summary}`,
            { close: true },
          );
        } catch (err) {
          log(`Aviso: no se pudo cerrar el issue #${req.issueNumber} en GitHub: ${(err as Error).message}`);
        }
      }
      await deps.push?.notifyRequestEvent({
        appSlug: req.appSlug,
        requestId: req.id,
        event: 'built',
        reason: summary,
        versionCode: built?.versionCode ?? null,
      });
    }
  } catch (e) {
    if (e instanceof AbortedError || signal?.aborted) {
      const cause = parseAbortCause(signal?.reason);
      const current = getRequest(db, req.id);
      if (cause?.kind === 'shutdown') {
        if (!current?.pushedSha && current && current.status !== 'discarded') {
          log(`Terminado sin publicar: ${cause.reason}`);
          finishRequest(db, req.id, 'failed', cause.reason.slice(0, 1000));
        }
        return;
      }
      const cancelReason = cause?.reason || 'Cancelada por el dueño.';
      if (current && current.status !== 'discarded') {
        finishRequest(db, req.id, 'discarded', cancelReason.slice(0, 1000));
      }
      log('Ejecución detenida tras cancelación.');
      return;
    }

    const stop = e instanceof Stop ? e : null;
    const reason = stop ? stop.message : `Error inesperado: ${(e as Error).message}`;
    const finalStatus = stop?.status ?? 'failed';
    log(`Terminado sin publicar: ${reason}`);
    const updated = finishRequest(db, req.id, finalStatus, reason.slice(0, 1000));
    if (updated && (finalStatus === 'failed' || finalStatus === 'discarded')) {
      await deps.push?.notifyRequestEvent({
        appSlug: req.appSlug,
        requestId: req.id,
        event: finalStatus,
        reason: reason.slice(0, 220),
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function implementAndPublish(job: Job): Promise<string> {
  const { deps, app, req, dir, signal, log } = job;
  let summary: string;
  if (req.kind === 'revert') {
    summary = await prepareRevert(dir, app, req, log, signal);
    await bumpVersion(deps.db, app, dir, log);
    const check = await verify(job);
    if (!check.ok) throw new Stop('failed', 'El código revertido no pasó la verificación.');
  } else {
    summary = await implementWithRetries(job);
  }
  await commitPushPublish(job, summary);
  return summary;
}

export function withBuildNumber(buildCmd: string, versionCode: number): string {
  const trimmed = buildCmd.trim();
  if (!/^flutter\s+build\s+apk\b/.test(trimmed) || /--build-number\b/.test(trimmed)) return trimmed;
  return `${trimmed} --build-number=${versionCode}`;
}

async function syncBuildFromMain(job: Job, sha: string): Promise<string> {
  const { deps, app, req, dir, signal, log, assertActive } = job;
  if (buildForRequest(deps.db, req.id)) return req.text;
  log(`Compilando commit externo ${sha.slice(0, 7)} desde ${app.branch}`);
  await fetchBranch(dir, app.branch, signal);
  await gitWithSignal(dir, signal, 'checkout', '-q', '--detach', sha);
  const fullMessage = (await gitWithSignal(dir, signal, 'log', '-1', '--format=%B', sha)).trim();
  const subject = fullMessage.split('\n')[0]?.trim() || req.text;
  const versionCode = Math.max(maxVersionCode(deps.db, app.slug) + 1, readVersionCode(dir, app));
  log(`Versión APK: ${versionCode} (sin ejecutar testCmd)`);
  const check = await verify(job, { skipTests: true, buildCmd: withBuildNumber(app.buildCmd, versionCode) });
  if (!check.ok) throw new Stop('failed', `El commit ${sha.slice(0, 7)} de ${app.branch} no compiló.`);
  assertActive();
  publish(job, versionCode, sha);
  const closedIssues = extractClosedIssueNumbers(fullMessage);
  const completedIds = completeIssueRequestsForCommit(
    deps.db,
    app.slug,
    closedIssues,
    `Publicada desde PR en ${app.branch} (${sha.slice(0, 7)}, APK v${versionCode}).`,
  );
  if (completedIds.length) {
    log(`Solicitudes de issue cerradas automáticamente: ${completedIds.map((id) => `#${id}`).join(', ')}`);
  }
  return subject;
}

async function resumePublished(job: Job, sha: string): Promise<void> {
  const { deps, app, req, dir, signal, log, assertActive } = job;
  log(`${app.branch} ya tenía ${sha.slice(0, 7)}; no se vuelve a implementar`);
  if (buildForRequest(deps.db, req.id)) return;
  await fetchBranch(dir, app.branch, signal);
  await gitWithSignal(dir, signal, 'checkout', '-q', '--detach', sha);
  const check = await verify(job);
  if (!check.ok) throw new Stop('failed', `El commit ${sha.slice(0, 7)} de ${app.branch} no compiló al republicar.`);
  assertActive();
  publish(job, readVersionCode(dir, app) || maxVersionCode(deps.db, app.slug) + 1, sha);
}

async function fetchBranch(dir: string, branch: string, signal?: AbortSignal): Promise<boolean> {
  const r = await run('git', ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
    cwd: dir,
    timeoutMs: 10 * 60 * 1000,
    signal,
  });
  if (r.aborted || signal?.aborted) throw new AbortedError();
  return r.code === 0;
}

function pubspecRel(app: Pick<App, 'appDir'>): string {
  return app.appDir ? path.posix.join(app.appDir, 'pubspec.yaml') : 'pubspec.yaml';
}

function pubspecLockRel(app: Pick<App, 'appDir'>): string {
  return app.appDir ? path.posix.join(app.appDir, 'pubspec.lock') : 'pubspec.lock';
}

function appWorkDir(dir: string, app: Pick<App, 'appDir'>): string {
  return app.appDir ? path.join(dir, app.appDir) : dir;
}

async function conflictedFiles(dir: string): Promise<string[]> {
  return (await git(dir, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
}

async function keepOurPubspec(dir: string, app: Pick<App, 'appDir'>): Promise<void> {
  const pubspec = pubspecRel(app);
  await git(dir, 'checkout', '--ours', '--', pubspec);
  await git(dir, 'add', pubspec);
}

const HIGH_SIGNAL_LINE =
  /\berror\s+[•-]\s|\bError:|EXCEPTION CAUGHT|\[E\]|Failed to compile|Compilation failed|^\s*Expected:|^\s*Actual:|undefined_\w+/i;

function normalizeErrorLine(line: string): string {
  return line
    .replace(/\/var\/lib\/cb-sandbox\/\d+\//g, '<sandbox>/')
    .replace(/:\d+:\d+\b/g, '')
    .replace(/\b\d{2}:\d{2}\b/g, '')
    .replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function failureSignature(step: string, output: string): string {
  const clean = withoutInfoLines(output.replace(/\x1b\[[0-9;]*m/g, ''));
  const lines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\(\d+ avisos "info" omitidos\)$/.test(l));
  const highSignal = lines.filter((l) => HIGH_SIGNAL_LINE.test(l)).map(normalizeErrorLine).filter(Boolean);
  if (highSignal.length > 0) {
    return `${step}:${[...new Set(highSignal)].sort().join('\n')}`;
  }
  const fallback = lines
    .map(normalizeErrorLine)
    .filter((l) => l && !/^\+\d+(?:\s+-\d+)?:?$/.test(l))
    .slice(-12);
  return `${step}:${fallback.join('\n')}`;
}

async function implementWithRetries(job: Job): Promise<string> {
  const { deps, app, req, dir, signal, log, assertActive } = job;
  const maxAttempts = getBrainSettings(deps.db, deps.config).maxAttempts || MAX_ATTEMPTS;
  const pubspec = pubspecRel(app);
  let feedback: string | undefined;
  let lastSignature: string | null = null;

  const checkRepeatedFailure = (attempt: number, signature: string) => {
    if (lastSignature !== null && signature === lastSignature && attempt < maxAttempts) {
      log('Error repetido en intentos consecutivos; se detiene para evitar consumo innecesario.');
      throw new Stop('failed', 'Se repitió el mismo error en intentos consecutivos.');
    }
    lastSignature = signature;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertActive();
    if (fs.existsSync(path.join(dir, pubspec))) {
      await gitWithSignal(dir, signal, 'checkout', 'HEAD', '--', pubspec);
    }

    log(`Intento ${attempt}/${maxAttempts}: IA implementa la solicitud`);
    const out = await deps.runner.implement({ cwd: dir, app, request: req, attempt, feedback, signal });
    assertActive();
    if (out.costUsd !== undefined) log(`Costo del intento: $${out.costUsd.toFixed(3)}`);
    if (out.refused) throw new Stop('discarded', `La IA no la implementó: ${out.refused}`);

    await discardLockfileEdits(dir, app);
    const gate = await checkDiff(dir, gateRules(app, req.forced));
    log(`Diff: ${gate.files.length} archivos, +${gate.added}/-${gate.removed}`);
    if (gate.files.length === 0) {
      feedback = 'You did not change any file. Implement the request, or refuse it with RECHAZO: and a reason.';
      log('Sin cambios');
      checkRepeatedFailure(attempt, 'no-changes');
      continue;
    }
    if (!gate.ok) {
      log(`Revisión del diff rechazada: ${gate.problems.join('; ')}`);
      await git(dir, 'reset', '-q', '--hard', 'HEAD');
      await git(dir, 'clean', '-fdq');
      feedback = `Your change was rejected and undone. Problems:\n- ${gate.problems.join('\n- ')}`;
      checkRepeatedFailure(attempt, `gate:${[...gate.problems].sort().join('|')}`);
      continue;
    }

    await bumpVersion(deps.db, app, dir, log);
    const check = await verify(job);
    if (check.ok) return spanishSummary(job, out.summary || 'Cambio implementado.');
    checkRepeatedFailure(attempt, check.signature);
    feedback = check.feedback;
  }
  throw new Stop('failed', `No pasó la verificación después de ${maxAttempts} intentos.`);
}

const SPANISH_FALLBACK = 'Aplicamos tu idea en la app.';
const ENGLISH_WORDS = new Set(['the', 'and', 'your', 'with', 'it', 'is', 'i', 'you', 'to', 'of', 'in', 'on', 'for', 'now', 'when', 'this', 'that', 'are', 'was']);
const SPANISH_WORDS = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'al', 'que', 'y', 'tu', 'su', 'con', 'en', 'un', 'una', 'para', 'por', 'ahora', 'se', 'es', 'lo']);

export function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const english = words.filter((w) => ENGLISH_WORDS.has(w)).length;
  const spanish = words.filter((w) => SPANISH_WORDS.has(w)).length;
  return english > spanish;
}

async function spanishSummary({ deps, dir, signal, log }: Job, summary: string): Promise<string> {
  if (!looksEnglish(summary)) return summary;
  log('El resumen de la IA vino en inglés; se pide en español');
  try {
    const spanish = (await deps.runner.toSpanish(summary, dir, signal)).trim();
    if (spanish && !looksEnglish(spanish)) return spanish;
    log('El resumen seguía sin estar en español; se usa un texto fijo');
  } catch (e) {
    if (e instanceof AbortedError || signal?.aborted) throw e;
    log(`No se pudo pedir el resumen en español (${(e as Error).message}); se usa un texto fijo`);
  }
  return SPANISH_FALLBACK;
}

export function withoutInfoLines(output: string): string {
  const lines = output.split('\n');
  const kept = lines.filter((l) => !/^\s*info\s+[•-]\s/.test(l));
  const dropped = lines.length - kept.length;
  return dropped ? `${kept.join('\n')}\n(${dropped} avisos "info" omitidos)` : output;
}

async function discardLockfileEdits(dir: string, app: Pick<App, 'appDir'>): Promise<void> {
  const lockfile = pubspecLockRel(app);
  if (!fs.existsSync(path.join(dir, lockfile))) return;
  await run('git', ['checkout', 'HEAD', '--', lockfile], { cwd: dir });
}

async function prepareRevert(
  dir: string,
  app: Pick<App, 'appDir'>,
  req: Request,
  log: (l: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!req.revertSha) throw new Stop('failed', 'Falta el commit a revertir.');
  log(`Revirtiendo ${req.revertSha.slice(0, 7)}`);
  const r = await run('git', ['revert', '--no-commit', req.revertSha], { cwd: dir, signal });
  if (r.aborted || signal?.aborted) throw new AbortedError();
  if (r.code !== 0) {
    const conflicted = await conflictedFiles(dir);
    const pubspec = pubspecRel(app);
    if (conflicted.length > 0 && conflicted.every((f) => f === pubspec)) await keepOurPubspec(dir, app);
    else throw new Stop('failed', `No se pudo revertir: conflicto en ${conflicted.join(', ') || 'el repo'}.`);
  }
  return `Se revirtió el cambio ${req.revertSha.slice(0, 7)}.`;
}

async function verify(
  { deps, app, dir, signal, log, assertActive }: Job,
  opts?: { skipTests?: boolean; buildCmd?: string },
): Promise<{ ok: true } | { ok: false; feedback: string; signature: string }> {
  const cmdCwd = appWorkDir(dir, app);
  const steps = [
    ['Preparación', app.prepareCmd, false],
    ['Pruebas', opts?.skipTests ? '' : app.testCmd, true],
    ['Compilación', opts?.buildCmd ?? app.buildCmd, false],
  ] as const;
  for (const [name, cmd, sandboxed] of steps) {
    if (!cmd) continue;
    assertActive();
    log(`${name}: ${cmd}`);
    const r = sandboxed
      ? await deps.sandbox.run(cmdCwd, cmd, STEP_TIMEOUT_MS, signal)
      : await runShell(cmd, { cwd: cmdCwd, timeoutMs: STEP_TIMEOUT_MS, signal });
    if (r.aborted || signal?.aborted) throw new AbortedError();
    if (r.code !== 0) {
      const relevant = withoutInfoLines(r.output);
      log(`${name} fallaron (${r.timedOut ? 'tiempo agotado' : `código ${r.code}`})\n${tail(relevant, 3000)}`);
      return {
        ok: false,
        feedback: `${name} failed:\n${tail(relevant, 8000)}`,
        signature: failureSignature(name, r.output),
      };
    }
  }
  if (!fs.existsSync(path.join(dir, app.apkPath))) {
    return {
      ok: false,
      feedback: `The build did not produce ${app.apkPath}.`,
      signature: `APK:missing:${app.apkPath}`,
    };
  }
  return { ok: true };
}

async function bumpVersion(db: Db, app: App, dir: string, log: (l: string) => void): Promise<number> {
  const file = path.join(dir, pubspecRel(app));
  const next = maxVersionCode(db, app.slug) + 1;
  if (!fs.existsSync(file)) return next;
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/^version:[ \t]*([^\s+]+)(?:\+(\d+))?[ \t]*$/m);
  if (!m) return next;
  const code = Math.max(next, Number(m[2] ?? 0) + 1);
  fs.writeFileSync(file, text.replace(m[0], `version: ${m[1]}+${code}`));
  log(`Versión ${m[1]}+${code}`);
  return code;
}

const VERSION_LINE = /^version:[^\n]*$/m;

function readVersionLine(dir: string, app: Pick<App, 'appDir'>): string | null {
  const file = path.join(dir, pubspecRel(app));
  return fs.existsSync(file) ? (fs.readFileSync(file, 'utf8').match(VERSION_LINE)?.[0] ?? null) : null;
}

function readVersionCode(dir: string, app: Pick<App, 'appDir'>): number {
  const m = readVersionLine(dir, app)?.match(/\+(\d+)/);
  return m ? Number(m[1]) : 0;
}

function commitSubject(req: Request): string {
  if (req.kind === 'revert') return `revert: ${req.text}`;
  const text = req.text.replace(/\s+/g, ' ');
  return `feat(brain): ${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`;
}

async function commitPushPublish(job: Job, summary: string): Promise<string> {
  const { deps, app, req, dir, signal, log, assertActive } = job;
  const branch = app.branch;
  const versionCode = readVersionCode(dir, app) || maxVersionCode(deps.db, app.slug) + 1;
  await gitWithSignal(dir, signal, 'add', '-A');
  await gitWithSignal(
    dir,
    signal,
    'commit',
    '-q',
    '-m',
    commitSubject(req),
    '-m',
    `Request #${req.id} via coordinating-brain.\n\n${summary}`,
  );

  if (await fetchBranch(dir, branch, signal)) {
    const upToDate = await run('git', ['merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'], { cwd: dir, signal });
    if (upToDate.aborted || signal?.aborted) throw new AbortedError();
    if (upToDate.code !== 0) {
      log(`${branch} cambió mientras se trabajaba; rebase del commit local`);
      const rb = await run('git', ['rebase', `origin/${branch}`], { cwd: dir, signal });
      if (rb.aborted || signal?.aborted) {
        await run('git', ['rebase', '--abort'], { cwd: dir });
        throw new AbortedError();
      }
      if (rb.code !== 0) {
        await run('git', ['rebase', '--abort'], { cwd: dir });
        throw new Stop('failed', `${branch} cambió y el cambio ya no aplica limpio.`);
      }
      const check = await verify(job);
      if (!check.ok) throw new Stop('failed', `Después de actualizar con ${branch}, ya no pasa la verificación.`);
    }
  }

  assertActive();
  const sha = await gitWithSignal(dir, signal, 'rev-parse', 'HEAD');
  log(`Push a ${branch}`);
  const push = await run('git', ['push', 'origin', `${sha}:refs/heads/${branch}`], {
    cwd: dir,
    timeoutMs: 5 * 60 * 1000,
    signal,
  });
  if (push.aborted || signal?.aborted) throw new AbortedError();
  if (push.code !== 0) throw new Stop('failed', `No se pudo subir a ${branch}: ${tail(push.output, 500)}`);
  recordPushedSha(deps.db, req.id, sha);
  publish(job, versionCode, sha);
  return sha;
}

function publish(job: Job, versionCode: number, sha: string): void {
  const { deps, app, req, dir, log } = job;
  const apkFile = storeApk(deps.config.apksDir, app.slug, path.join(dir, app.apkPath), versionCode, sha);
  addBuild(deps.db, { requestId: req.id, appSlug: app.slug, versionCode, apkFile, commitSha: sha });
  log(`APK publicado: ${apkFile}`);
}

export function storeApk(apksDir: string, slug: string, source: string, versionCode: number, sha: string): string {
  const destDir = path.join(apksDir, slug);
  fs.mkdirSync(destDir, { recursive: true });
  const name = `${slug}-v${versionCode}-${sha.slice(0, 7)}.apk`;
  const tmp = path.join(destDir, `.${name}.tmp`);
  fs.copyFileSync(source, tmp);
  fs.renameSync(tmp, path.join(destDir, name));
  return name;
}
