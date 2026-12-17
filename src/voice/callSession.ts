import crypto from 'node:crypto';

import WebSocket from 'ws';

import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { App, Request, VoiceCall } from '../store.ts';
import {
  appendLog,
  createVoiceCall,
  discardRequestById,
  finishVoiceCall,
  forceRequest,
  getBrainSettings,
  getRequest,
  getVoiceCall,
  latestBuild,
  listRequests,
  markVoiceCallAnswered,
  retryRequestById,
} from '../store.ts';
import { FORCED_LOG_LINE } from '../web/html.ts';
import type { GeminiLiveConnector, GeminiLiveSession, GeminiToolCall, GeminiToolSpec } from './geminiLive.ts';
import { connectGeminiLive } from './geminiLive.ts';

export type SubmitRequestFn = (
  slug: string,
  text: string,
  opts?: { allowCore?: boolean; mode?: 'issue' | 'direct'; authorEmail?: string; authorName?: string },
) => Promise<{ ok: true; request: Request } | { ok: false; error: string }> | { ok: true; request: Request } | { ok: false; error: string };

const OUTPUT_PCM_BYTES_PER_MS = 48;
const DEFAULT_PLAYBACK_MARGIN_MS = 500;

const COUNTDOWN_CLOSING_RE =
  /\b(cuelgo|colgar[eé]|cierro|cerrar[eé]|se cerrar[aá]|hanging up|hang up|closing)\b.{0,32}\b(5|cinco|five)\s+(segundos?|seconds?)\b/i;

const CLOSING_FAREWELL_RE =
  /\b(hasta luego|hasta pronto|adi[oó]s|nos vemos|cu[ií]date|chao|chau|bye|goodbye|see you|talk to you later|que tengas (un )?(buen|excelente|bonito)|buen d[ií]a|buenas noches|cuelgo|colgando)\b/i;

export function isCountdownClosing(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || /[?¿]/.test(cleaned)) return false;
  return COUNTDOWN_CLOSING_RE.test(cleaned);
}

export function isClosingFarewell(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || /[?¿]/.test(cleaned) || COUNTDOWN_CLOSING_RE.test(cleaned)) return false;
  return CLOSING_FAREWELL_RE.test(cleaned);
}

export interface VoiceSessionDeps {
  db: Db;
  config: Config;
  app: App;
  callerEmail: string;
  callerName: string;
  incomingCallId?: string;
  submitRequest: SubmitRequestFn;
  runRequestLocally?: (requestId: number, opts?: { allowCore?: boolean }) => Promise<boolean>;
  cancelRequest?: (requestId: number, reason?: string) => Promise<boolean>;
  wakeWorker?: () => void;
  abortWorker?: (requestId: number, reason?: string) => boolean;
  connector?: GeminiLiveConnector;
  farewellHangupDelayMs?: number;
  countdownHangupDelayMs?: number;
  playbackMarginMs?: number;
}

const VOICE_TOOLS: GeminiToolSpec[] = [
  {
    name: 'manage_draft',
    description:
      'Manage the live draft list of requested changes during this call before submitting. Add each idea as the owner describes it, or update, remove, list, or clear items.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'update', 'remove', 'list', 'clear'],
          description: 'Action to perform on the current call draft list.',
        },
        item: {
          type: 'string',
          description: 'Short, clear plain-text description of a single change to add or replace (required for add and update).',
        },
        index: {
          type: 'integer',
          description: '1-based item number in the draft list (required for update and remove).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'submit_request',
    description:
      'Submit one consolidated feature request or bug fix covering all items in the draft list to Coordinating Brain ONLY AFTER the owner said they have no more ideas to add, you summarized the full draft list aloud, and they explicitly confirmed in a subsequent turn.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Clean, compressed, actionable description covering all confirmed items to implement (plain text, no markdown, max 2000 characters).',
        },
        user_confirmed: {
          type: 'boolean',
          description:
            'Must be true ONLY after you summarized the complete list aloud, asked for final confirmation, and the owner explicitly replied yes.',
        },
        allow_core: {
          type: 'boolean',
          description:
            'Set to true only when the owner explicitly confirms the changes may modify protected core files, dependencies, or Android permissions.',
        },
        run_directly: {
          type: 'boolean',
          description:
            'Leave false by default so Cerebro opens a GitHub Issue for Idea Judge. Set to true only when the owner explicitly asks Cerebro to code and build it directly right now without Idea Judge.',
        },
      },
      required: ['text', 'user_confirmed'],
    },
  },
  {
    name: 'list_recent_requests',
    description: 'List recent requests, their statuses, reasons, and latest APK version for this app.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'decide_request',
    description: 'Take action on a failed, discarded, queued, or running request by ID when the owner explicitly instructs you.',
    parameters: {
      type: 'object',
      properties: {
        request_id: {
          type: 'integer',
          description: 'Numeric ID of the request.',
        },
        action: {
          type: 'string',
          enum: ['retry', 'force', 'discard', 'run_local'],
          description: 'Action to take on the request. Use run_local to execute an existing GitHub Issue request directly in Cerebro right now. Use force to rerun a failed or discarded request with protected core unlocked and optional extra notes.',
        },
        reason: {
          type: 'string',
          description: 'Optional short reason when discarding.',
        },
        notes: {
          type: 'string',
          description: 'Optional extra comments or clarifications to refine the request when using action="force".',
        },
      },
      required: ['request_id', 'action'],
    },
  },
  {
    name: 'end_call',
    description:
      'Hang up the voice call immediately after saying a brief goodbye when the owner explicitly asks to hang up or says goodbye. Do NOT call this for the automatic 5-second post-submission closing countdown.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short reason for ending the call.',
        },
      },
    },
  },
];

function buildInstructions(params: {
  appName: string;
  callerName: string;
  incomingCall: VoiceCall | null;
  incomingRequest: Request | null;
  latestVersion: number | null;
}): string {
  const lines = [
    `You are Cerebro, the personal voice engineering assistant for ${params.appName}.`,
    `You are speaking on a live phone call with ${params.callerName || 'the owner'}.`,
    'Speak naturally, concisely, and warmly in the same language they speak (Spanish by default unless they speak English).',
    'Keep each turn short (1-3 spoken sentences) — this is a phone call, never read markdown or bullet lists.',
    'You collect ALL requested changes from the call into a single draft list and submit ONE consolidated request at the end:',
    '1. When they describe an idea, feature, or bug fix, ask brief clarifying question(s) only if something is unclear.',
    '2. Record each clear idea in the draft list by calling manage_draft(action="add", item=...). Do NOT call submit_request yet.',
    '3. After adding an item, confirm briefly that it was noted and ask what else they want to add (for example: "Anotado. ¿Qué más quieres agregar?").',
    '4. If they want to edit, remove, or review items already in the draft list, use manage_draft(action="update" | "remove" | "list" | "clear").',
    '5. Wait until they say they have no more ideas (for example: "ya es todo", "nada más", "eso es todo", "that\'s all"). Then summarize and compress the ENTIRE draft list in 1-2 short spoken sentences and ask for ONE final confirmation (for example: "Entonces en resumen quieres..., ¿lo envío así?").',
    '6. STOP speaking and wait for their reply. NEVER call submit_request in the same turn you ask for confirmation.',
    '7. If they correct or add details during confirmation, update the draft with manage_draft, re-summarize, and ask for confirmation again.',
    '8. Only after they explicitly confirm ("sí", "dale", "envíalo", "correcto", "yes"), call submit_request ONCE with user_confirmed=true and a clean, compressed plain-text prompt covering every item in the draft list. By default leave run_directly=false so Cerebro opens a GitHub Issue for Idea Judge; only set run_directly=true if the owner explicitly asks to skip Idea Judge and build it directly in Cerebro right now.',
    '9. Once submit_request (or decide_request) succeeds, confirm briefly in 1 sentence (mention the GitHub Issue number if status is "issue") and explicitly tell them that if they do not need anything else, you will hang up automatically in 5 seconds (for example: "Listo, ya envié tus cambios. Si no necesitas nada más, cuelgo en 5 segundos."). Do NOT call end_call for this 5-second countdown — the server runs the 5-second silence timer automatically and cancels it if they speak again. If submit_request fails validation, explain why briefly.',
    'If any item in the draft list clearly touches protected core areas (sign-in, Cerebro mailbox/voice, dependencies, or Android permissions), ask during the final confirmation whether they want to authorize modifying the core; if they confirm, pass allow_core=true to submit_request so it runs unlocked and publishes directly if tests pass.',
    'If a previous request was discarded or failed because it needed core access or clarification, explain why and offer to force it with decide_request(action="force", notes=...) so it incorporates any extra comments, unlocks the core, and publishes directly if tests pass.',
    'Always use list_recent_requests instead of guessing statuses or versions.',
    'Before calling a slow tool like submit_request or list_recent_requests, say a few natural words like "Déjame enviarlo" or "Déjame revisar".',
    'Only call end_call after a brief farewell when the owner explicitly asks to hang up now or says goodbye directly (for example: "adiós", "cuelga ya", "nos vemos", "bye") and there is no unsubmitted draft waiting for confirmation.',
  ];

  if (params.latestVersion !== null) {
    lines.push(`Latest available APK build for ${params.appName}: v${params.latestVersion}.`);
  }

  if (params.incomingCall) {
    lines.push(
      '',
      'THIS IS AN INBOUND CALL THAT YOU INITIATED TO UPDATE THE OWNER:',
      `Trigger event: ${params.incomingCall.triggerEvent}`,
      `Reason: ${params.incomingCall.reason || 'Update available.'}`,
    );
    if (params.incomingRequest) {
      lines.push(
        `Related request #${params.incomingRequest.id} (status: ${params.incomingRequest.status}): "${params.incomingRequest.text}"`,
      );
      if (params.incomingRequest.reason) {
        lines.push(`Result details: ${params.incomingRequest.reason}`);
      }
    }
    lines.push(
      'Greet them immediately, explain the update in 1-2 sentences, and ask if they want to take any action (download/test, retry, force with comments, discard, or add follow-up ideas).',
    );
  }

  return lines.join('\n');
}

export async function runVoiceCallSession(clientWs: WebSocket, deps: VoiceSessionDeps): Promise<void> {
  const { db, config, app, callerEmail, callerName, submitRequest, wakeWorker } = deps;
  const connector = deps.connector ?? connectGeminiLive;
  const settings = getBrainSettings(db, config);

  const sendJson = (payload: Record<string, unknown>) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(payload));
    }
  };

  if (!config.voice.geminiApiKey) {
    sendJson({ type: 'error', code: 'voice_unconfigured', message: 'Voice calls require GEMINI_API_KEY on Coordinating Brain.' });
    clientWs.close(1008, 'voice_unconfigured');
    return;
  }

  let call: VoiceCall | null = null;
  if (deps.incomingCallId) {
    const existing = getVoiceCall(db, deps.incomingCallId);
    if (existing && existing.appSlug === app.slug) {
      markVoiceCallAnswered(db, existing.id);
      call = getVoiceCall(db, existing.id);
    }
  }
  const isInbound = call !== null;
  if (!call) {
    call = createVoiceCall(db, {
      id: crypto.randomUUID(),
      appSlug: app.slug,
      direction: 'outbound',
      triggerEvent: 'user_call',
      status: 'active',
    });
  }

  const incomingRequest = call.requestId ? getRequest(db, call.requestId) : null;
  const latest = latestBuild(db, app.slug);
  const instructions = buildInstructions({
    appName: app.name,
    callerName,
    incomingCall: isInbound ? call : null,
    incomingRequest,
    latestVersion: latest?.versionCode ?? null,
  });

  const transcriptLines: string[] = [];
  const draftItems: string[] = [];
  let ended = false;
  let gemini: GeminiLiveSession | null = null;
  let hangupTimer: ReturnType<typeof setTimeout> | null = null;
  let activeHangup: { reason: string; delayMs: number; cancellable: boolean } | null = null;
  let pendingHangup: { reason: string; delayMs: number } | null = null;
  let hangupAfterTurn: { reason: string; delayMs: number; cancellable: boolean; ready: boolean; heardAgent: boolean } | null = null;
  let playbackEndsAtMs = 0;
  let currentAgentTurn = '';
  let interruptedThisTurn = false;
  const farewellDelayMs = deps.farewellHangupDelayMs ?? 1400;
  const countdownDelayMs = deps.countdownHangupDelayMs ?? 5000;
  const playbackMarginMs = deps.playbackMarginMs ?? DEFAULT_PLAYBACK_MARGIN_MS;
  const countdownSeconds = Math.max(1, Math.round(countdownDelayMs / 1000));

  const draftSnapshot = () => ({
    ok: true,
    count: draftItems.length,
    items: draftItems.map((text, i) => ({ index: i + 1, text })),
  });

  const remainingPlaybackMs = () => Math.max(0, playbackEndsAtMs - Date.now());

  const recordAgentAudio = (byteLength: number) => {
    if (byteLength <= 0) return;
    const now = Date.now();
    const durationMs = Math.ceil(byteLength / OUTPUT_PCM_BYTES_PER_MS);
    playbackEndsAtMs = (playbackEndsAtMs > now ? playbackEndsAtMs : now + playbackMarginMs) + durationMs;
  };

  const scheduleHangup = (reason: string, delayMs: number, cancellable: boolean) => {
    if (ended) return;
    if (hangupTimer) clearTimeout(hangupTimer);
    activeHangup = { reason, delayMs, cancellable };
    const totalDelayMs = remainingPlaybackMs() + delayMs;
    hangupTimer = setTimeout(() => finalize(reason), totalDelayMs);
  };

  const deferHangupUntilTurnCompletes = () => {
    if (activeHangup?.cancellable && hangupTimer) {
      clearTimeout(hangupTimer);
      hangupTimer = null;
      hangupAfterTurn = { ...activeHangup, ready: true, heardAgent: true };
      activeHangup = null;
    }
  };

  const cancelAutoHangup = () => {
    hangupAfterTurn = null;
    if (activeHangup?.cancellable && hangupTimer) {
      clearTimeout(hangupTimer);
      hangupTimer = null;
      activeHangup = null;
    }
  };

  const finalize = (reason: string) => {
    if (ended) return;
    ended = true;
    if (hangupTimer) clearTimeout(hangupTimer);
    gemini?.close();
    finishVoiceCall(db, call!.id, 'ended', transcriptLines.join('\n'));
    sendJson({ type: 'ended', reason });
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1000, reason.slice(0, 80));
    }
  };

  async function executeTool(tc: GeminiToolCall): Promise<unknown> {
    if (tc.name === 'manage_draft') {
      const action = typeof tc.args.action === 'string' ? tc.args.action : '';
      if (action === 'add') {
        const item = typeof tc.args.item === 'string' ? tc.args.item.trim() : '';
        if (!item) return { ok: false, error: 'Item text is required to add to the draft list.' };
        draftItems.push(item);
        const index = draftItems.length;
        sendJson({
          type: 'tool_event',
          name: 'manage_draft',
          action: 'add',
          ok: true,
          count: draftItems.length,
          summary: `+ #${index}: ${item}`,
        });
        return draftSnapshot();
      }
      if (action === 'update') {
        const index = Number(tc.args.index);
        const item = typeof tc.args.item === 'string' ? tc.args.item.trim() : '';
        if (!Number.isInteger(index) || index < 1 || index > draftItems.length) {
          return { ok: false, error: 'Valid 1-based item index is required.', count: draftItems.length, items: draftSnapshot().items };
        }
        if (!item) return { ok: false, error: 'Replacement item text is required.' };
        draftItems[index - 1] = item;
        sendJson({
          type: 'tool_event',
          name: 'manage_draft',
          action: 'update',
          ok: true,
          count: draftItems.length,
          summary: `~ #${index}: ${item}`,
        });
        return draftSnapshot();
      }
      if (action === 'remove') {
        const index = Number(tc.args.index);
        if (!Number.isInteger(index) || index < 1 || index > draftItems.length) {
          return { ok: false, error: 'Valid 1-based item index is required.', count: draftItems.length, items: draftSnapshot().items };
        }
        const [removed] = draftItems.splice(index - 1, 1);
        sendJson({
          type: 'tool_event',
          name: 'manage_draft',
          action: 'remove',
          ok: true,
          count: draftItems.length,
          summary: `- #${index}: ${removed}`,
        });
        return draftSnapshot();
      }
      if (action === 'list') {
        return draftSnapshot();
      }
      if (action === 'clear') {
        draftItems.length = 0;
        sendJson({
          type: 'tool_event',
          name: 'manage_draft',
          action: 'clear',
          ok: true,
          count: 0,
          summary: 'Lista limpiada',
        });
        return draftSnapshot();
      }
      return { ok: false, error: 'Unsupported draft action.' };
    }

    if (tc.name === 'list_recent_requests') {
      const recent = listRequests(db, { appSlug: app.slug, limit: 5 });
      const currentLatest = latestBuild(db, app.slug);
      return {
        latestVersionCode: currentLatest?.versionCode ?? null,
        requests: recent.map((r) => ({
          id: r.id,
          status: r.status,
          text: r.text,
          reason: r.reason,
        })),
      };
    }

    if (tc.name === 'submit_request') {
      const providedText = typeof tc.args.text === 'string' ? tc.args.text.trim() : '';
      const fallbackText =
        draftItems.length === 1 ? draftItems[0] : draftItems.map((item, i) => `${i + 1}. ${item}`).join('\n');
      const text = providedText || fallbackText;
      if (!text) return { ok: false, error: 'Request text is required.' };
      if (tc.args.user_confirmed !== true) {
        return {
          ok: false,
          error:
            'Confirmation required. Summarize the complete draft list aloud, ask for final confirmation, wait for explicit confirmation, and only then call submit_request with user_confirmed=true.',
        };
      }
      const allowCore = tc.args.allow_core === true;
      const runDirectly = tc.args.run_directly === true;
      const res = await submitRequest(app.slug, text, {
        allowCore,
        mode: runDirectly ? 'direct' : undefined,
        authorEmail: callerEmail,
        authorName: callerName,
      });
      if (!res.ok) {
        sendJson({ type: 'tool_event', name: 'submit_request', ok: false, summary: res.error });
        return { ok: false, error: res.error };
      }
      draftItems.length = 0;
      hangupAfterTurn = { reason: 'request_submitted', delayMs: countdownDelayMs, cancellable: true, ready: false, heardAgent: false };
      sendJson({
        type: 'tool_event',
        name: 'submit_request',
        ok: true,
        requestId: res.request.id,
        status: res.request.status,
        issueNumber: res.request.issueNumber,
        issueUrl: res.request.issueUrl,
        summary: res.request.issueNumber
          ? `Issue #${res.request.issueNumber} creado (#${res.request.id})`
          : `Request #${res.request.id}: ${res.request.status}`,
      });
      return {
        ok: true,
        requestId: res.request.id,
        status: res.request.status,
        issueNumber: res.request.issueNumber,
        issueUrl: res.request.issueUrl,
        reason: res.request.reason,
        autoHangupInSeconds: countdownSeconds,
      };
    }

    if (tc.name === 'decide_request') {
      const requestId = Number(tc.args.request_id);
      const action = typeof tc.args.action === 'string' ? tc.args.action : '';
      const reason = typeof tc.args.reason === 'string' ? tc.args.reason.trim() : '';
      const target = Number.isInteger(requestId) ? getRequest(db, requestId) : null;
      if (!target || target.appSlug !== app.slug) {
        return { ok: false, error: 'Request not found for this app.' };
      }
      if (action === 'retry') {
        const changed = retryRequestById(db, target.id);
        if (changed) {
          wakeWorker?.();
          hangupAfterTurn = { reason: 'request_retry', delayMs: countdownDelayMs, cancellable: true, ready: false, heardAgent: false };
        }
        sendJson({
          type: 'tool_event',
          name: 'decide_request',
          ok: changed,
          requestId: target.id,
          summary: changed ? `Retrying #${target.id}` : 'Could not retry',
        });
        return {
          ok: changed,
          status: changed ? 'approved' : target.status,
          ...(changed ? { autoHangupInSeconds: countdownSeconds } : {}),
        };
      }
      if (action === 'force') {
        const notes = typeof tc.args.notes === 'string' ? tc.args.notes.trim() : '';
        const changed = forceRequest(db, target.id, { notes });
        if (changed) {
          appendLog(db, target.id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
          wakeWorker?.();
          hangupAfterTurn = { reason: 'request_force', delayMs: countdownDelayMs, cancellable: true, ready: false, heardAgent: false };
        }
        sendJson({
          type: 'tool_event',
          name: 'decide_request',
          ok: changed,
          requestId: target.id,
          summary: changed ? `Forced #${target.id} (core unlocked)` : 'Could not force',
        });
        return {
          ok: changed,
          status: changed ? 'approved' : target.status,
          ...(changed ? { autoHangupInSeconds: countdownSeconds } : {}),
        };
      }
      if (action === 'run_local') {
        const changed = deps.runRequestLocally ? await deps.runRequestLocally(target.id) : false;
        if (changed) {
          hangupAfterTurn = { reason: 'request_run_local', delayMs: countdownDelayMs, cancellable: true, ready: false, heardAgent: false };
        }
        sendJson({
          type: 'tool_event',
          name: 'decide_request',
          ok: changed,
          requestId: target.id,
          summary: changed ? `Running #${target.id} in Cerebro` : 'Could not run locally',
        });
        return {
          ok: changed,
          status: changed ? 'approved' : target.status,
          ...(changed ? { autoHangupInSeconds: countdownSeconds } : {}),
        };
      }
      if (action === 'discard' || action === 'reject') {
        const discardReason = reason || 'Descartada por voz.';
        let changed: boolean;
        if (deps.cancelRequest) {
          changed = await deps.cancelRequest(target.id, discardReason);
        } else {
          changed = discardRequestById(db, target.id, discardReason);
          if (changed) {
            appendLog(db, target.id, discardReason);
            deps.abortWorker?.(target.id, discardReason);
          }
        }
        if (changed) {
          hangupAfterTurn = { reason: 'request_discard', delayMs: countdownDelayMs, cancellable: true, ready: false, heardAgent: false };
        }
        sendJson({
          type: 'tool_event',
          name: 'decide_request',
          ok: changed,
          requestId: target.id,
          summary: changed ? `Closed #${target.id}` : 'Could not close',
        });
        return {
          ok: changed,
          ...(changed ? { autoHangupInSeconds: countdownSeconds } : {}),
        };
      }
      return { ok: false, error: 'Unsupported action.' };
    }

    if (tc.name === 'end_call') {
      if (hangupAfterTurn?.cancellable || activeHangup?.cancellable) {
        return { ok: true, autoHangupInSeconds: countdownSeconds };
      }
      const reason = typeof tc.args.reason === 'string' && tc.args.reason.trim() ? tc.args.reason.trim() : 'completed';
      pendingHangup = { reason, delayMs: farewellDelayMs };
      scheduleHangup(reason, Math.max(farewellDelayMs, 10_000), false);
      return { ok: true };
    }

    return { ok: false, error: `Unknown tool: ${tc.name}` };
  }

  try {
    gemini = await connector({
      apiKey: config.voice.geminiApiKey,
      model: settings.geminiLiveModel,
      voice: settings.geminiVoice,
      instructions,
      tools: VOICE_TOOLS,
      onEvent(ev) {
        if (ended) return;
        if (ev.type === 'audio') {
          recordAgentAudio(ev.pcm.length);
          if (hangupAfterTurn?.ready) hangupAfterTurn.heardAgent = true;
          deferHangupUntilTurnCompletes();
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(ev.pcm, { binary: true });
          }
          return;
        }
        if (ev.type === 'transcript') {
          transcriptLines.push(`${ev.role}: ${ev.text}`);
          if (ev.role === 'agent') {
            currentAgentTurn = currentAgentTurn ? `${currentAgentTurn} ${ev.text}` : ev.text;
            if (hangupAfterTurn?.ready) hangupAfterTurn.heardAgent = true;
            deferHangupUntilTurnCompletes();
          } else {
            cancelAutoHangup();
          }
          sendJson({ type: 'transcript', role: ev.role, text: ev.text });
          return;
        }
        if (ev.type === 'interrupted') {
          interruptedThisTurn = true;
          currentAgentTurn = '';
          playbackEndsAtMs = 0;
          cancelAutoHangup();
          sendJson({ type: 'interrupted' });
          return;
        }
        if (ev.type === 'turn_complete') {
          const spoken = currentAgentTurn;
          const wasInterrupted = interruptedThisTurn;
          currentAgentTurn = '';
          interruptedThisTurn = false;
          sendJson({ type: 'turn_complete' });
          if (!wasInterrupted && hangupAfterTurn?.ready && hangupAfterTurn.heardAgent) {
            const next = hangupAfterTurn;
            hangupAfterTurn = null;
            scheduleHangup(next.reason, next.delayMs, next.cancellable);
          } else if (pendingHangup) {
            scheduleHangup(pendingHangup.reason, Math.min(pendingHangup.delayMs, 1200), false);
          } else if (!wasInterrupted && isCountdownClosing(spoken)) {
            scheduleHangup('countdown_close', countdownDelayMs, true);
          } else if (!wasInterrupted && isClosingFarewell(spoken)) {
            scheduleHangup('farewell', farewellDelayMs, true);
          }
          return;
        }
        if (ev.type === 'go_away') {
          finalize('session_limit');
          return;
        }
        if (ev.type === 'tool_calls') {
          void Promise.all(
            ev.calls.map(async (tc) => ({
              id: tc.id,
              name: tc.name,
              result: await executeTool(tc),
            })),
          ).then((results) => {
            if (ended) return;
            if (hangupAfterTurn && !hangupAfterTurn.ready) {
              hangupAfterTurn.ready = true;
            }
            gemini?.sendToolResults(results);
          });
        }
      },
      onError(err) {
        sendJson({ type: 'error', message: err.message });
        finalize('upstream_error');
      },
      onClose() {
        finalize('upstream_closed');
      },
    });
  } catch (err) {
    finishVoiceCall(db, call.id, 'ended', '');
    sendJson({ type: 'error', message: (err as Error).message });
    clientWs.close(1011, 'gemini_connect_failed');
    return;
  }

  sendJson({
    type: 'ready',
    callId: call.id,
    appSlug: app.slug,
    appName: app.name,
    direction: call.direction,
    triggerEvent: call.triggerEvent,
    reason: call.reason,
  });

  if (isInbound) {
    gemini.sendText('The owner just answered your incoming call. Greet them now and explain the update briefly.', true);
  } else {
    gemini.sendText(`The owner just called you about ${app.name}. Give a short 1-sentence greeting asking what they want to change or check.`, true);
  }

  clientWs.on('message', (data, isBinary) => {
    if (ended || !gemini) return;
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data as ArrayBuffer)]);
      if (buf.length > 0) gemini.sendAudio(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString('utf8')) as { type?: string; text?: string };
      if (msg.type === 'hangup') {
        finalize('user_hangup');
      } else if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        cancelAutoHangup();
        transcriptLines.push(`user: ${msg.text.trim()}`);
        gemini.sendText(msg.text.trim(), true);
      }
    } catch {
      return;
    }
  });

  clientWs.on('close', () => finalize('client_disconnected'));
  clientWs.on('error', () => finalize('client_error'));
}
