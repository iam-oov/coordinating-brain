import { INTERRUPTED_REASON, claimNextApproved } from '../store.ts';
import type { AbortCause, PipelineDeps } from './pipeline.ts';
import { processRequest } from './pipeline.ts';

export interface WorkerHandle {
  wake(): void;
  abort(requestId: number, reason?: string): boolean;
  activeRequestId(): number | null;
  stop(opts?: { abortActive?: boolean }): Promise<void>;
}

export function startWorker(deps: PipelineDeps, pollMs: number, onError: (e: unknown) => void = console.error): WorkerHandle {
  let stopped = false;
  let wakeUp: (() => void) | null = null;
  let active: { id: number; controller: AbortController } | null = null;

  const sleep = () =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, pollMs);
      wakeUp = () => {
        clearTimeout(t);
        resolve();
      };
    });

  const loop = (async () => {
    while (!stopped) {
      try {
        const req = claimNextApproved(deps.db);
        if (req) {
          const controller = new AbortController();
          active = { id: req.id, controller };
          try {
            await processRequest(deps, req, { signal: controller.signal });
          } finally {
            active = null;
          }
          continue;
        }
      } catch (e) {
        onError(e);
      }
      await sleep();
    }
  })();

  return {
    wake: () => wakeUp?.(),
    abort: (requestId: number, reason = 'Cancelada por el dueño.') => {
      if (!active || active.id !== requestId) return false;
      active.controller.abort({ kind: 'cancel', reason } satisfies AbortCause);
      return true;
    },
    activeRequestId: () => active?.id ?? null,
    stop: async (opts?: { abortActive?: boolean }) => {
      stopped = true;
      wakeUp?.();
      if (opts?.abortActive && active) {
        active.controller.abort({ kind: 'shutdown', reason: INTERRUPTED_REASON } satisfies AbortCause);
      }
      await loop;
    },
  };
}
