import crypto from 'node:crypto';

import WebSocket from 'ws';

import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { App, Request, VoiceCall } from '../store.ts';
import {
  appendLog,
  createVoiceCall,
  decideRequest,
  decideReview,
  discardRequestById,
  finishVoiceCall,
  forceRequest,
  getBrainSettings,
  getRequest,
  getUser,
  getVoiceCall,
  latestBuildFor,
  listRequests,
  markVoiceCallAnswered,
  retryRequestById,
} from '../store.ts';
import { FORCED_LOG_LINE } from '../web/html.ts';
import type { GeminiLiveConnector, GeminiLiveSession, GeminiToolCall, GeminiToolSpec } from './geminiLive.ts';
import { connectGeminiLive } from './geminiLive.ts';

export type SubmitRequestFn = (
  uid: number,
  slug: string,
  text: string,
  opts?: { allowCore?: boolean },
) => Promise<{ ok: true; request: Request } | { ok: false; error: string }>;

const CLOSING_FAREWELL_RE =
  /\b(hasta luego|hasta pronto|adi[oó]s|nos vemos|cu[ií]date|chao|chau|bye|goodbye|see you|talk to you later|que tengas (un )?(buen|excelente|bonito)|buen d[ií]a|buenas noches|cuelgo|colgando)\b/i;

export function isClosingFarewell(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || /[?¿]/.test(cleaned)) return false;
  return CLOSING_FAREWELL_RE.test(cleaned);
}

export interface VoiceSessionDeps {
  db: Db;
  config: Config;
  app: App;
  userId: number;
  isAdmin: boolean;
  incomingCallId?: string;
  submitRequest: SubmitRequestFn;
  wakeWorker?: () => void;
  connector?: GeminiLiveConnector;
  farewellHangupDelayMs?: number;
}

const VOICE_TOOLS: GeminiToolSpec[] = [
  {
    name: 'submit_request',
    description:
      'Submit a clear, concise feature request or bug fix for this app to Coordinating Brain ONLY AFTER you have summarized the exact change aloud to the user and the user explicitly confirmed it in a subsequent turn.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Clean, actionable description of the change or bug fix to implement (16-280 characters, plain text, no markdown).',
        },
        user_confirmed: {
          type: 'boolean',
          description:
            'Must be true ONLY after you summarized the understood change aloud, asked the user to confirm, and the user explicitly replied yes.',
        },
        allow_core: {
          type: 'boolean',
          description:
            'Admin only. Set to true only when the admin explicitly confirms the change may modify protected core files, dependencies, or Android permissions and publish directly to main if tests pass.',
        },
      },
      required: ['text', 'user_confirmed'],
    },
  },
  {
    name: 'list_recent_requests',
    description: 'List the user’s recent requests, their statuses, reasons, and latest APK version for this app.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'decide_request',
    description: 'Take action on a pending, review, failed, or discarded request by ID when the user explicitly instructs you.',
    parameters: {
      type: 'object',
      properties: {
        request_id: {
          type: 'integer',
          description: 'Numeric ID of the request.',
        },
        action: {
          type: 'string',
          enum: ['approve', 'retry', 'force', 'reject'],
          description: 'Action to take on the request. Use force (admin only) to rerun a failed or discarded request with protected core unlocked and publish directly if tests pass.',
        },
        reason: {
          type: 'string',
          description: 'Optional short reason when rejecting.',
        },
        notes: {
          type: 'string',
          description: 'Optional extra comments or clarifications from the admin to refine the request when using action="force".',
        },
      },
      required: ['request_id', 'action'],
    },
  },
  {
    name: 'end_call',
    description: 'Hang up the voice call after saying a brief goodbye.',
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
  userName: string;
  isAdmin: boolean;
  incomingCall: VoiceCall | null;
  incomingRequest: Request | null;
  latestVersion: number | null;
}): string {
  const lines = [
    `You are Cerebro, the personal voice engineering assistant for ${params.appName}.`,
    `You are speaking on a live phone call with ${params.userName || 'the user'}.`,
    'Speak naturally, concisely, and warmly in the same language the user speaks (Spanish by default unless they speak English).',
    'Keep each turn short (1-3 spoken sentences) — this is a phone call, never read markdown or bullet lists.',
    'When the user wants a change, feature, or bug fix:',
    '1. If anything is unclear or ambiguous, ask brief clarifying question(s) until you fully understand what they want.',
    '2. Before calling submit_request, summarize in 1-2 short spoken sentences the exact change you understood and explicitly ask the user to confirm (for example: "Entonces quieres que..., ¿lo entendí bien y lo envío así?").',
    '3. STOP speaking and wait for the user to reply. NEVER call submit_request in the same turn you ask for confirmation.',
    '4. If the user corrects or adds details, re-summarize the updated change and ask for confirmation again.',
    '5. Only after the user explicitly confirms ("sí", "dale", "envíalo", "correcto", "yes"), call submit_request with user_confirmed=true and a clean 16-280 character prompt.',
    '6. Tell the user the resulting status (approved & building, held for review, or rejected with reason).',
    ...(params.isAdmin
      ? [
          'The user is an admin. If a requested change clearly touches protected core areas (sign-in, Cerebro mailbox/voice, main.dart, dependencies, or Android permissions), ask during confirmation whether they want to authorize modifying the core; if they confirm, pass allow_core=true to submit_request so it runs unlocked and publishes directly if tests pass.',
          'If a previous request was discarded, rejected, or failed because it needed core access or clarification, explain why and offer to force it with decide_request(action="force", notes=...) so it incorporates any extra comments from the admin, unlocks the core, and publishes directly if tests pass.',
        ]
      : []),
    'Always use list_recent_requests instead of guessing statuses or versions.',
    'Before calling any tool, say a few natural words like "Déjame enviarlo" or "Déjame revisar".',
    'When the conversation reaches a goodbye or closing conclusion (for example the user says "gracias", "es todo", "nada más", "adiós", "nos vemos", "bye", or confirms they do not need anything else), ALWAYS say a brief farewell and immediately call end_call so the call hangs up automatically. Never leave the call open after saying goodbye.',
  ];

  if (params.latestVersion !== null) {
    lines.push(`Latest available APK build for this user: v${params.latestVersion}.`);
  }

  if (params.incomingCall) {
    lines.push(
      '',
      'THIS IS AN INBOUND CALL THAT YOU INITIATED TO UPDATE THE USER:',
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
      'Greet the user immediately, explain the update in 1-2 sentences, and ask if they want to take any action (download/test, retry, approve, discard, or submit a follow-up idea).',
    );
  }

  return lines.join('\n');
}

export async function runVoiceCallSession(clientWs: WebSocket, deps: VoiceSessionDeps): Promise<void> {
  const { db, config, app, userId, isAdmin, submitRequest, wakeWorker } = deps;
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
    if (existing && existing.userId === userId && existing.appSlug === app.slug) {
      markVoiceCallAnswered(db, existing.id);
      call = getVoiceCall(db, existing.id);
    }
  }
  const isInbound = call !== null;
  if (!call) {
    call = createVoiceCall(db, {
      id: crypto.randomUUID(),
      appSlug: app.slug,
      userId,
      direction: 'outbound',
      triggerEvent: 'user_call',
      status: 'active',
    });
  }

  const user = getUser(db, userId);
  const incomingRequest = call.requestId ? getRequest(db, call.requestId) : null;
  const latest = latestBuildFor(db, app, userId);
  const instructions = buildInstructions({
    appName: app.name,
    userName: user?.name ?? '',
    isAdmin,
    incomingCall: isInbound ? call : null,
    incomingRequest,
    latestVersion: latest?.versionCode ?? null,
  });

  const transcriptLines: string[] = [];
  let ended = false;
  let gemini: GeminiLiveSession | null = null;
  let hangupTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingHangupReason: string | null = null;
  let currentAgentTurn = '';
  let interruptedThisTurn = false;
  const farewellDelayMs = deps.farewellHangupDelayMs ?? 1400;

  const scheduleHangup = (reason: string, delayMs: number) => {
    if (ended) return;
    if (hangupTimer) clearTimeout(hangupTimer);
    hangupTimer = setTimeout(() => finalize(reason), delayMs);
  };

  const cancelAutoHangup = () => {
    if (!pendingHangupReason && hangupTimer) {
      clearTimeout(hangupTimer);
      hangupTimer = null;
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
    if (tc.name === 'list_recent_requests') {
      const recent = listRequests(db, { userId, appSlug: app.slug, limit: 5 });
      const currentLatest = latestBuildFor(db, app, userId);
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
      const text = typeof tc.args.text === 'string' ? tc.args.text.trim() : '';
      if (!text) return { ok: false, error: 'Request text is required.' };
      if (tc.args.user_confirmed !== true) {
        return {
          ok: false,
          error:
            'Confirmation required. Summarize the exact change aloud to the user, ask if you understood correctly, wait for their explicit confirmation, and only then call submit_request with user_confirmed=true.',
        };
      }
      const allowCore = isAdmin && tc.args.allow_core === true;
      const res = await submitRequest(userId, app.slug, text, { allowCore });
      if (!res.ok) {
        sendJson({ type: 'tool_event', name: 'submit_request', ok: false, summary: res.error });
        return { ok: false, error: res.error };
      }
      sendJson({
        type: 'tool_event',
        name: 'submit_request',
        ok: true,
        requestId: res.request.id,
        status: res.request.status,
        summary: `Request #${res.request.id}: ${res.request.status}`,
      });
      return {
        ok: true,
        requestId: res.request.id,
        status: res.request.status,
        reason: res.request.reason,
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
      if (!isAdmin && target.userId !== userId) {
        return { ok: false, error: 'You can only decide your own requests.' };
      }
      if (action === 'approve') {
        if (!isAdmin) return { ok: false, error: 'Only an admin can approve held requests.' };
        const changed =
          target.status === 'review'
            ? decideReview(db, target.id, true)
            : decideRequest(db, target.id, { approve: true });
        if (changed) wakeWorker?.();
        sendJson({ type: 'tool_event', name: 'decide_request', ok: changed, requestId: target.id, summary: changed ? `Approved #${target.id}` : 'Could not approve' });
        return { ok: changed, status: changed ? 'approved' : target.status };
      }
      if (action === 'retry') {
        const changed = retryRequestById(db, target.id);
        if (changed) wakeWorker?.();
        sendJson({ type: 'tool_event', name: 'decide_request', ok: changed, requestId: target.id, summary: changed ? `Retrying #${target.id}` : 'Could not retry' });
        return { ok: changed, status: changed ? 'approved' : target.status };
      }
      if (action === 'force') {
        if (!isAdmin) return { ok: false, error: 'Only an admin can force requests with core unlocked.' };
        const notes = typeof tc.args.notes === 'string' ? tc.args.notes.trim() : '';
        const changed = forceRequest(db, target.id, Date.now(), { skipReview: true, notes });
        if (changed) {
          appendLog(db, target.id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
          wakeWorker?.();
        }
        sendJson({ type: 'tool_event', name: 'decide_request', ok: changed, requestId: target.id, summary: changed ? `Forced #${target.id} (core unlocked)` : 'Could not force' });
        return { ok: changed, status: changed ? 'approved' : target.status };
      }
      if (action === 'reject') {
        const changed =
          target.status === 'pending' && isAdmin
            ? decideRequest(db, target.id, { approve: false, reason: reason || 'Rechazada por voz.' })
            : target.status === 'review' && isAdmin
              ? decideReview(db, target.id, false)
              : discardRequestById(db, target.id, reason || 'Descartada por voz.');
        sendJson({ type: 'tool_event', name: 'decide_request', ok: changed, requestId: target.id, summary: changed ? `Closed #${target.id}` : 'Could not close' });
        return { ok: changed };
      }
      return { ok: false, error: 'Unsupported action.' };
    }

    if (tc.name === 'end_call') {
      const reason = typeof tc.args.reason === 'string' && tc.args.reason.trim() ? tc.args.reason.trim() : 'completed';
      pendingHangupReason = reason;
      scheduleHangup(reason, Math.max(farewellDelayMs, 3500));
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
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(ev.pcm, { binary: true });
          }
          return;
        }
        if (ev.type === 'transcript') {
          transcriptLines.push(`${ev.role}: ${ev.text}`);
          if (ev.role === 'agent') {
            currentAgentTurn = currentAgentTurn ? `${currentAgentTurn} ${ev.text}` : ev.text;
          } else {
            cancelAutoHangup();
          }
          sendJson({ type: 'transcript', role: ev.role, text: ev.text });
          return;
        }
        if (ev.type === 'interrupted') {
          interruptedThisTurn = true;
          currentAgentTurn = '';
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
          if (pendingHangupReason) {
            scheduleHangup(pendingHangupReason, Math.min(farewellDelayMs, 1200));
          } else if (!wasInterrupted && isClosingFarewell(spoken)) {
            scheduleHangup('farewell', farewellDelayMs);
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
            if (!ended) gemini?.sendToolResults(results);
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
    gemini.sendText('The user just answered your incoming call. Greet them now and explain the update briefly.', true);
  } else {
    gemini.sendText(`The user just called you about ${app.name}. Give a short 1-sentence greeting asking what they want to change or check.`, true);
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
