import WebSocket from 'ws';

export const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export interface GeminiToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface GeminiToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type GeminiLiveEvent =
  | { type: 'audio'; pcm: Buffer }
  | { type: 'transcript'; role: 'user' | 'agent'; text: string }
  | { type: 'interrupted' }
  | { type: 'turn_complete' }
  | { type: 'tool_calls'; calls: GeminiToolCall[] }
  | { type: 'go_away'; reason: string };

export interface GeminiLiveSession {
  sendAudio(pcm16k: Buffer): void;
  sendText(text: string, turnComplete?: boolean): void;
  sendToolResults(results: Array<{ id: string; name: string; result: unknown }>): void;
  close(): void;
}

export interface GeminiLiveConnectOptions {
  apiKey: string;
  model: string;
  voice: string;
  instructions: string;
  tools: GeminiToolSpec[];
  url?: string;
  onEvent: (event: GeminiLiveEvent) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
}

export type GeminiLiveConnector = (opts: GeminiLiveConnectOptions) => Promise<GeminiLiveSession>;

export function parseGeminiLiveMessage(raw: unknown): GeminiLiveEvent[] {
  if (!raw || typeof raw !== 'object') return [];
  const msg = raw as Record<string, unknown>;
  const out: GeminiLiveEvent[] = [];

  const toolCall = msg.toolCall as { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
  if (toolCall?.functionCalls?.length) {
    out.push({
      type: 'tool_calls',
      calls: toolCall.functionCalls.map((fc) => ({
        id: String(fc.id ?? ''),
        name: String(fc.name ?? ''),
        args: fc.args && typeof fc.args === 'object' ? fc.args : {},
      })),
    });
  }

  if (msg.goAway !== undefined) {
    out.push({ type: 'go_away', reason: typeof msg.goAway === 'string' ? msg.goAway : JSON.stringify(msg.goAway) });
  }

  const sc = msg.serverContent as
    | {
        interrupted?: boolean;
        turnComplete?: boolean;
        modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
        inputTranscription?: { text?: string };
        outputTranscription?: { text?: string };
      }
    | undefined;

  if (sc) {
    if (sc.interrupted) out.push({ type: 'interrupted' });
    for (const part of sc.modelTurn?.parts ?? []) {
      const b64 = part.inlineData?.data;
      if (b64) out.push({ type: 'audio', pcm: Buffer.from(b64, 'base64') });
    }
    if (sc.inputTranscription?.text) {
      out.push({ type: 'transcript', role: 'user', text: sc.inputTranscription.text });
    }
    if (sc.outputTranscription?.text) {
      out.push({ type: 'transcript', role: 'agent', text: sc.outputTranscription.text });
    }
    if (sc.turnComplete || sc.interrupted) {
      out.push({ type: 'turn_complete' });
    }
  }

  return out;
}

export function buildGeminiSetupMessage(opts: Pick<GeminiLiveConnectOptions, 'model' | 'voice' | 'instructions' | 'tools'>) {
  const model = opts.model.startsWith('models/') ? opts.model : `models/${opts.model}`;
  const setup: Record<string, unknown> = {
    model,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: opts.voice },
        },
      },
    },
    systemInstruction: {
      parts: [{ text: opts.instructions }],
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
  if (opts.tools.length > 0) {
    setup.tools = [{ functionDeclarations: opts.tools }];
  }
  return { setup };
}

export function connectGeminiLive(opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> {
  if (!opts.apiKey) {
    return Promise.reject(new Error('GEMINI_API_KEY is not configured on Coordinating Brain.'));
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.url ?? GEMINI_LIVE_WS_URL, {
      headers: { 'x-goog-api-key': opts.apiKey },
    });

    let setupDone = false;
    const setupTimer = setTimeout(() => {
      if (!setupDone) {
        ws.terminate();
        reject(new Error('Gemini Live setup timed out.'));
      }
    }, 15_000);

    const session: GeminiLiveSession = {
      sendAudio(pcm16k: Buffer) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            realtimeInput: {
              audio: {
                data: pcm16k.toString('base64'),
                mimeType: 'audio/pcm;rate=16000',
              },
            },
          }),
        );
      },
      sendText(text: string, turnComplete = true) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text }] }],
              turnComplete,
            },
          }),
        );
      },
      sendToolResults(results) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: results.map((r) => ({
                id: r.id,
                name: r.name,
                response: { result: r.result },
              })),
            },
          }),
        );
      },
      close() {
        clearTimeout(setupTimer);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      },
    };

    ws.on('open', () => {
      ws.send(JSON.stringify(buildGeminiSetupMessage(opts)));
    });

    ws.on('message', (data) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!setupDone) {
        clearTimeout(setupTimer);
        if ('setupComplete' in parsed) {
          setupDone = true;
          resolve(session);
          return;
        }
        ws.close();
        reject(new Error(`Gemini Live setup failed: ${JSON.stringify(parsed).slice(0, 240)}`));
        return;
      }
      for (const ev of parseGeminiLiveMessage(parsed)) {
        opts.onEvent(ev);
      }
    });

    ws.on('error', (err) => {
      clearTimeout(setupTimer);
      if (!setupDone) {
        reject(err);
      } else {
        opts.onError?.(err);
      }
    });

    ws.on('close', (code, reason) => {
      clearTimeout(setupTimer);
      if (!setupDone) {
        reject(new Error(`Gemini Live closed during setup (${code}): ${reason.toString('utf8')}`));
      } else {
        opts.onClose?.(code, reason.toString('utf8'));
      }
    });
  });
}
