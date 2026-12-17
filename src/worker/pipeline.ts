import fs from 'node:fs';
import path from 'node:path';

import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { PushNotifier } from '../push/fcm.ts';
import type { App, Request } from '../store.ts';
import {
  addBuild,
  appendLog,
  buildForRequest,
  finishRequest,
  getApp,
  maxVersionCode,
  recordPushedSha,
} from '../store.ts';
import { checkDiff, gateRules } from './diffGate.ts';
import { git, run, runShell, tail } from './exec.ts';
import type { AgentRunner } from './runner.ts';
import type { TestSandbox } from './sandbox.ts';

export const MAX_ATTEMPTS = 3;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

export interface PipelineDeps {
  db: Db;
  config: Config;
  runner: AgentRunner;
  sandbox: TestSandbox;
  push?: PushNotifier;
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
  log: (line: string) => void;
}

export async function processRequest(deps: PipelineDeps, req: Request): Promise<void> {
  const { db, config } = deps;
  const log = (line: string) => appendLog(db, req.id, line);
  const app = getApp(db, req.appSlug);
  const dir = path.join(config.workDir, `${req.appSlug}-${req.id}`);

  try {
    if (!app) throw new Stop('failed', `La app ${req.appSlug} ya no existe.`);
    const job: Job = { deps, app, req, dir, log };
    fs.mkdirSync(config.workDir, { recursive: true });
    fs.rmSync(dir, { recursive: true, force: true });
    log(`Clonando ${app.repoUrl} (${app.branch})`);
    await git(config.workDir, 'clone', '--branch', app.branch, '--single-branch', app.repoUrl, dir);
    await git(dir, 'config', 'user.name', config.gitAuthorName);
    await git(dir, 'config', 'user.email', config.gitAuthorEmail);

    let summary = req.reason || 'Cambio implementado.';
    if (req.pushedSha) {
      await resumePublished(job, req.pushedSha);
    } else {
      summary = await implementAndPublish(job);
    }

    finishRequest(db, req.id, 'built', summary);
    const built = buildForRequest(db, req.id);
    await deps.push?.notifyRequestEvent({
      appSlug: req.appSlug,
      requestId: req.id,
      event: 'built',
      reason: summary,
      versionCode: built?.versionCode ?? null,
    });
  } catch (e) {
    const stop = e instanceof Stop ? e : null;
    const reason = stop ? stop.message : `Error inesperado: ${(e as Error).message}`;
    const finalStatus = stop?.status ?? 'failed';
    log(`Terminado sin publicar: ${reason}`);
    finishRequest(db, req.id, finalStatus, reason.slice(0, 1000));
    if (finalStatus === 'failed' || finalStatus === 'discarded') {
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
  const { deps, app, req, dir, log } = job;
  let summary: string;
  if (req.kind === 'revert') {
    summary = await prepareRevert(dir, app, req, log);
    await bumpVersion(deps.db, app, dir, log);
    const check = await verify(job);
    if (!check.ok) throw new Stop('failed', 'El código revertido no pasó la verificación.');
  } else {
    summary = await implementWithRetries(job);
  }
  await commitPushPublish(job, summary);
  return summary;
}

async function resumePublished(job: Job, sha: string): Promise<void> {
  const { deps, app, req, dir, log } = job;
  log(`${app.branch} ya tenía ${sha.slice(0, 7)}; no se vuelve a implementar`);
  if (buildForRequest(deps.db, req.id)) return;
  await fetchBranch(dir, app.branch);
  await git(dir, 'checkout', '-q', '--detach', sha);
  const check = await verify(job);
  if (!check.ok) throw new Stop('failed', `El commit ${sha.slice(0, 7)} de ${app.branch} no compiló al republicar.`);
  publish(job, readVersionCode(dir, app) || maxVersionCode(deps.db, app.slug) + 1, sha);
}

async function fetchBranch(dir: string, branch: string): Promise<boolean> {
  const r = await run('git', ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
    cwd: dir,
    timeoutMs: 10 * 60 * 1000,
  });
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

async function implementWithRetries(job: Job): Promise<string> {
  const { deps, app, req, dir, log } = job;
  const pubspec = pubspecRel(app);
  let feedback: string | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (fs.existsSync(path.join(dir, pubspec))) {
      await git(dir, 'checkout', 'HEAD', '--', pubspec);
    }

    log(`Intento ${attempt}/${MAX_ATTEMPTS}: IA implementa la solicitud`);
    const out = await deps.runner.implement({ cwd: dir, app, request: req, attempt, feedback });
    if (out.costUsd !== undefined) log(`Costo del intento: $${out.costUsd.toFixed(3)}`);
    if (out.refused) throw new Stop('discarded', `La IA no la implementó: ${out.refused}`);

    await discardLockfileEdits(dir, app);
    const gate = await checkDiff(dir, gateRules(app, req.forced));
    log(`Diff: ${gate.files.length} archivos, +${gate.added}/-${gate.removed}`);
    if (gate.files.length === 0) {
      feedback = 'You did not change any file. Implement the request, or refuse it with RECHAZO: and a reason.';
      log('Sin cambios');
      continue;
    }
    if (!gate.ok) {
      log(`Revisión del diff rechazada: ${gate.problems.join('; ')}`);
      await git(dir, 'reset', '-q', '--hard', 'HEAD');
      await git(dir, 'clean', '-fdq');
      feedback = `Your change was rejected and undone. Problems:\n- ${gate.problems.join('\n- ')}`;
      continue;
    }

    await bumpVersion(deps.db, app, dir, log);
    const check = await verify(job);
    if (check.ok) return spanishSummary(job, out.summary || 'Cambio implementado.');
    feedback = check.feedback;
  }
  throw new Stop('failed', `No pasó la verificación después de ${MAX_ATTEMPTS} intentos.`);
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

async function spanishSummary({ deps, dir, log }: Job, summary: string): Promise<string> {
  if (!looksEnglish(summary)) return summary;
  log('El resumen de la IA vino en inglés; se pide en español');
  try {
    const spanish = (await deps.runner.toSpanish(summary, dir)).trim();
    if (spanish && !looksEnglish(spanish)) return spanish;
    log('El resumen seguía sin estar en español; se usa un texto fijo');
  } catch (e) {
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

async function prepareRevert(dir: string, app: Pick<App, 'appDir'>, req: Request, log: (l: string) => void): Promise<string> {
  if (!req.revertSha) throw new Stop('failed', 'Falta el commit a revertir.');
  log(`Revirtiendo ${req.revertSha.slice(0, 7)}`);
  const r = await run('git', ['revert', '--no-commit', req.revertSha], { cwd: dir });
  if (r.code !== 0) {
    const conflicted = await conflictedFiles(dir);
    const pubspec = pubspecRel(app);
    if (conflicted.length > 0 && conflicted.every((f) => f === pubspec)) await keepOurPubspec(dir, app);
    else throw new Stop('failed', `No se pudo revertir: conflicto en ${conflicted.join(', ') || 'el repo'}.`);
  }
  return `Se revirtió el cambio ${req.revertSha.slice(0, 7)}.`;
}

async function verify({ deps, app, dir, log }: Job): Promise<{ ok: true } | { ok: false; feedback: string }> {
  const cmdCwd = appWorkDir(dir, app);
  const steps = [
    ['Preparación', app.prepareCmd, false],
    ['Pruebas', app.testCmd, true],
    ['Compilación', app.buildCmd, false],
  ] as const;
  for (const [name, cmd, sandboxed] of steps) {
    if (!cmd) continue;
    log(`${name}: ${cmd}`);
    const r = sandboxed
      ? await deps.sandbox.run(cmdCwd, cmd, STEP_TIMEOUT_MS)
      : await runShell(cmd, { cwd: cmdCwd, timeoutMs: STEP_TIMEOUT_MS });
    if (r.code !== 0) {
      const relevant = withoutInfoLines(r.output);
      log(`${name} fallaron (${r.timedOut ? 'tiempo agotado' : `código ${r.code}`})\n${tail(relevant, 3000)}`);
      return { ok: false, feedback: `${name} failed:\n${tail(relevant, 8000)}` };
    }
  }
  if (!fs.existsSync(path.join(dir, app.apkPath))) {
    return { ok: false, feedback: `The build did not produce ${app.apkPath}.` };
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
  const { deps, app, req, dir, log } = job;
  const branch = app.branch;
  const versionCode = readVersionCode(dir, app) || maxVersionCode(deps.db, app.slug) + 1;
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', commitSubject(req), '-m', `Request #${req.id} via coordinating-brain.\n\n${summary}`);

  if (await fetchBranch(dir, branch)) {
    const upToDate = await run('git', ['merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'], { cwd: dir });
    if (upToDate.code !== 0) {
      log(`${branch} cambió mientras se trabajaba; rebase del commit local`);
      const rb = await run('git', ['rebase', `origin/${branch}`], { cwd: dir });
      if (rb.code !== 0) {
        await run('git', ['rebase', '--abort'], { cwd: dir });
        throw new Stop('failed', `${branch} cambió y el cambio ya no aplica limpio.`);
      }
      const check = await verify(job);
      if (!check.ok) throw new Stop('failed', `Después de actualizar con ${branch}, ya no pasa la verificación.`);
    }
  }

  const sha = await git(dir, 'rev-parse', 'HEAD');
  log(`Push a ${branch}`);
  const push = await run('git', ['push', 'origin', `${sha}:refs/heads/${branch}`], { cwd: dir, timeoutMs: 5 * 60 * 1000 });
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
