import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export class AbortedError extends Error {
  constructor(message = 'Operación cancelada.') {
    super(message);
    this.name = 'AbortedError';
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AbortedError();
}

export interface ExecResult {
  code: number;
  output: string;
  timedOut: boolean;
  aborted: boolean;
}

const MAX_OUTPUT = 200_000;
const ABORT_GRACE_MS = 1500;

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  signal?: AbortSignal;
}

function terminateProcessTree(child: ChildProcess, force: boolean): void {
  const sig: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      try {
        child.kill(sig);
      } catch {
        return;
      }
      return;
    }
  }
  try {
    child.kill(sig);
  } catch {
    return;
  }
}

export function run(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ code: 130, output: '', timedOut: false, aborted: true });
  }
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let output = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > MAX_OUTPUT * 2) output = output.slice(-MAX_OUTPUT);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          terminateProcessTree(child, true);
        }, opts.timeoutMs)
      : null;
    const onAbort = () => {
      if (aborted || settled) return;
      aborted = true;
      terminateProcessTree(child, false);
      killTimer = setTimeout(() => {
        terminateProcessTree(child, true);
      }, ABORT_GRACE_MS);
    };
    const cleanup = () => {
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      cleanup();
      resolve({ code: aborted ? 130 : 127, output: `${output}\n${e.message}`, timedOut, aborted });
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code: code ?? (aborted ? 130 : 1), output: output.slice(-MAX_OUTPUT), timedOut, aborted });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export function runShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  return run('/bin/sh', ['-c', command], opts);
}

export async function gitWithSignal(cwd: string, signal: AbortSignal | undefined, ...args: string[]): Promise<string> {
  const r = await run('git', args, { cwd, timeoutMs: 10 * 60 * 1000, signal });
  if (r.aborted || signal?.aborted) throw new AbortedError();
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}): ${r.output.trim().slice(-2000)}`);
  return r.output.trim();
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitWithSignal(cwd, undefined, ...args);
}

export function tail(s: string, max = 6000): string {
  return s.length <= max ? s : `…${s.slice(-max)}`;
}
