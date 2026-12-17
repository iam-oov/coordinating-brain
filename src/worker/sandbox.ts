import fs from 'node:fs';
import path from 'node:path';

import type { ExecResult } from './exec.ts';
import { run, runShell } from './exec.ts';

export interface TestSandbox {
  run(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult>;
}

export class DirectSandbox implements TestSandbox {
  run(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    return runShell(command, { cwd, timeoutMs, signal });
  }
}

const SKIPPED = new Set(['.git', 'build', '.dart_tool/hooks_runner', '.dart_tool/flutter_build']);

export class SystemdSandbox implements TestSandbox {
  readonly root: string;
  readonly systemctl: string;
  readonly sharedCaches: string[];
  private last = 0;

  constructor(root: string, systemctl = 'systemctl', sharedCaches: string[] = []) {
    this.root = root;
    this.systemctl = systemctl;
    this.sharedCaches = sharedCaches;
  }

  private async openSharedCaches(signal?: AbortSignal): Promise<void> {
    for (const dir of this.sharedCaches) {
      if (signal?.aborted) return;
      if (!fs.existsSync(dir)) continue;
      await run(
        'find',
        [dir, '(', '(', '-type', 'd', '!', '-perm', '-g=rx', ')', '-o', '(', '-type', 'f', '!', '-perm', '-g=r', ')', ')', '-exec', 'chmod', 'g+rX', '{}', '+'],
        { cwd: dir, timeoutMs: 120_000, signal },
      );
    }
  }

  private nextId(): string {
    this.last = Math.max(Date.now(), this.last + 1);
    return String(this.last);
  }

  async run(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    if (signal?.aborted) return { code: 130, output: '', timedOut: false, aborted: true };
    const id = this.nextId();
    const unit = `cb-test@${id}.service`;
    const box = path.join(this.root, id);
    try {
      fs.mkdirSync(box);
      fs.cpSync(cwd, box, { recursive: true, filter: (src) => src === cwd || !SKIPPED.has(path.relative(cwd, src)) });
      if (signal?.aborted) return { code: 130, output: '', timedOut: false, aborted: true };
      fs.writeFileSync(path.join(box, '.cmd'), `${command}\n`);
      await run('chmod', ['-R', 'g+rwX', box], { cwd: box, signal });
      await this.openSharedCaches(signal);
      if (signal?.aborted) return { code: 130, output: '', timedOut: false, aborted: true };
      const r = await run(this.systemctl, ['start', '--wait', unit], { cwd: box, timeoutMs, signal });
      if (r.aborted || r.timedOut) {
        await run(this.systemctl, ['stop', unit], { cwd: this.root, timeoutMs: 30_000 });
      }
      const outFile = path.join(box, '.out');
      const output = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      return {
        code: r.code,
        output: r.code === 0 ? output : `${output}\n${r.output}`.trim(),
        timedOut: r.timedOut,
        aborted: r.aborted,
      };
    } finally {
      removeBestEffort(box);
    }
  }
}

function removeBestEffort(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    return;
  }
}
