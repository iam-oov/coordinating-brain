import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import WebSocket from 'ws';

import { JEEP_OBD2, TALK_BUDDY } from '../src/apps.ts';
import { FcmHttpV1Sender, createPushNotifier, parseGoogleServicesClientConfig } from '../src/push/fcm.ts';
import { buildServer } from '../src/server.ts';
import {
  createRequest,
  getBrainSettings,
  getRequest,
  getVoiceCall,
  listPushTokens,
  listRequests,
  saveBrainSettings,
  upsertApp,
  upsertPushToken,
} from '../src/store.ts';
import { isClosingFarewell, isCountdownClosing, runVoiceCallSession } from '../src/voice/callSession.ts';
import type { GeminiLiveConnectOptions, GeminiLiveSession } from '../src/voice/geminiLive.ts';
import { buildGeminiSetupMessage, parseGeminiLiveMessage } from '../src/voice/geminiLive.ts';
import { ALLOWED_EMAIL, fakeGoogle, tempDir, testSetup } from './helpers.ts';

test('parseGoogleServicesClientConfig matches package name and FcmHttpV1Sender signs RS256 JWT + prunes stale tokens', async () => {
  const dir = tempDir('fcm-test-');
  const gsFile = path.join(dir, 'google-services.json');
  fs.writeFileSync(
    gsFile,
    JSON.stringify({
      project_info: { project_id: 'valdoh-demo', project_number: '270967585578' },
      client: [
        {
          client_info: {
            mobilesdk_app_id: '1:270967585578:android:abc123',
            android_client_info: { package_name: 'ai.talkbuddy.talkbuddy' },
          },
          api_key: [{ current_key: 'AIzaTestKey123' }],
        },
      ],
    }),
  );

  const parsed = parseGoogleServicesClientConfig(gsFile, 'talkbuddy');
  assert.deepEqual(parsed, {
    provider: 'fcm',
    projectId: 'valdoh-demo',
    applicationId: '1:270967585578:android:abc123',
    apiKey: 'AIzaTestKey123',
    senderId: '270967585578',
  });

  // Generate an ephemeral RSA keypair for the fake service account
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const saFile = path.join(dir, 'sa.json');
  fs.writeFileSync(
    saFile,
    JSON.stringify({
      project_id: 'valdoh-demo',
      client_email: 'fcm-test@valdoh-demo.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      token_uri: 'https://oauth2.test/token',
    }),
  );

  const sentPayloads: Array<Record<string, unknown>> = [];
  let fcmCalls = 0;
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u === 'https://oauth2.test/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.fake', expires_in: 3600 }), { status: 200 });
    }
    fcmCalls++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { message: { token: string } };
    sentPayloads.push(body as unknown as Record<string, unknown>);
    if (body.message.token === 'stale-tok') {
      return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', message: 'UNREGISTERED' } }), { status: 404 });
    }
    return new Response(JSON.stringify({ name: 'projects/valdoh-demo/messages/1' }), { status: 200 });
  }) as unknown as typeof fetch;

  const sender = new FcmHttpV1Sender(saFile, { apiBase: 'https://fcm.test', fetchImpl: fakeFetch });
  const { config, db } = testSetup();
  upsertApp(db, TALK_BUDDY);
  upsertPushToken(db, 'talkbuddy', 'good-tok');
  upsertPushToken(db, 'talkbuddy', 'stale-tok');
  const req = createRequest(db, { appSlug: 'talkbuddy', text: 'Add dark theme toggle' });
  assert.ok(req.ok);

  const notifier = createPushNotifier(db, config, { sender, clientConfigResolver: () => parsed });

  // Default ringOnBuilt = true -> creates inbound voice_call and sends high-priority incoming_call push
  const r1 = await notifier.notifyRequestEvent({
    appSlug: 'talkbuddy',
    requestId: req.request.id,
    event: 'built',
    reason: 'Dark theme toggle ready in v2.',
    versionCode: 2,
  });
  assert.equal(r1.sent, 1);
  assert.ok(r1.callId);
  assert.equal(getVoiceCall(db, r1.callId)?.direction, 'inbound');
  assert.equal(getVoiceCall(db, r1.callId)?.status, 'ringing');
  // Stale token was pruned automatically
  assert.deepEqual(listPushTokens(db, 'talkbuddy').map((t) => t.token), ['good-tok']);
  assert.equal(fcmCalls, 2);

  // Turning ringOnBuilt = false -> sends silent build_ready notification without creating a voice_call
  saveBrainSettings(db, { ringOnBuilt: false });
  const r2 = await notifier.notifyRequestEvent({
    appSlug: 'talkbuddy',
    requestId: req.request.id,
    event: 'built',
    reason: 'Silent update v3.',
    versionCode: 3,
  });
  assert.equal(r2.sent, 1);
  assert.equal(r2.callId, undefined);
  const lastMsg = sentPayloads[sentPayloads.length - 1] as { message: { data: { type: string }; android: { priority: string } } };
  assert.equal(lastMsg.message.data.type, 'build_ready');
  assert.equal(lastMsg.message.android.priority, 'NORMAL');
});

test('Gemini Live message parser and setup builder handle audio, transcripts, barge-in, and tool calls', () => {
  const setup = buildGeminiSetupMessage({
    model: 'gemini-3.8-live',
    voice: 'Charon',
    instructions: 'Hello',
    tools: [{ name: 'submit_request', description: 'Submit', parameters: { type: 'object', properties: {} } }],
  });
  assert.equal((setup.setup as { model: string }).model, 'models/gemini-3.8-live');

  const events = parseGeminiLiveMessage({
    toolCall: { functionCalls: [{ id: 'c1', name: 'submit_request', args: { text: 'Fix font' } }] },
    serverContent: {
      interrupted: true,
      modelTurn: { parts: [{ inlineData: { data: Buffer.from([1, 2, 3, 4]).toString('base64') } }] },
      inputTranscription: { text: 'Cambia la fuente' },
      outputTranscription: { text: 'Listo, lo mando.' },
      turnComplete: true,
    },
  });
  assert.ok(events.some((e) => e.type === 'tool_calls' && e.calls[0].name === 'submit_request'));
  assert.ok(events.some((e) => e.type === 'interrupted'));
  assert.ok(events.some((e) => e.type === 'audio' && e.pcm.equals(Buffer.from([1, 2, 3, 4]))));
  assert.ok(events.some((e) => e.type === 'transcript' && e.role === 'user' && e.text === 'Cambia la fuente'));
  assert.ok(events.some((e) => e.type === 'transcript' && e.role === 'agent' && e.text === 'Listo, lo mando.'));
  assert.ok(events.some((e) => e.type === 'turn_complete'));
});

test('Voice WebSocket bridges PCM audio over TCP/IP, executes submit_request + decide_request tools, and saves transcript', async () => {
  const { config, db } = testSetup();
  const voiceConfig = {
    ...config,
    voice: { ...config.voice, geminiApiKey: 'test-gemini-key' },
  };
  upsertApp(db, TALK_BUDDY);

  const google = await fakeGoogle();
  let wakes = 0;
  let capturedOpts: GeminiLiveConnectOptions | null = null;
  const receivedAudio: Buffer[] = [];
  const toolResults: Array<Array<{ id: string; name: string; result: unknown }>> = [];

  const fakeConnector = async (opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> => {
    capturedOpts = opts;
    return {
      sendAudio(pcm) {
        receivedAudio.push(pcm);
      },
      sendText() {},
      sendToolResults(results) {
        toolResults.push(results);
      },
      close() {},
    };
  };

  const push = createPushNotifier(db, voiceConfig, {
    sender: { send: async () => ({ ok: true, unregistered: false }) },
    clientConfigResolver: () => ({
      provider: 'fcm',
      projectId: 'p1',
      applicationId: '1:1:android:1',
      apiKey: 'key1',
      senderId: '1',
    }),
  });

  const server = buildServer({
    config: voiceConfig,
    db,
    google: google.auth,
    push,
    geminiConnector: fakeConnector,
    wakeWorker: () => wakes++,
  });

  await server.listen({ port: 0, host: '127.0.0.1' });
  const addr = server.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const idToken = await google.signIdToken({ sub: 'owner-sub', email: ALLOWED_EMAIL, name: 'Osvaldo' });
    const login = await server.inject({
      method: 'POST',
      url: '/api/login/google',
      payload: { idToken, app: 'talkbuddy' },
    });
    const { token } = login.json() as { token: string };

    // Push config & device push token registration
    const cfgRes = await server.inject({
      method: 'GET',
      url: '/api/push/config?app=talkbuddy',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(cfgRes.statusCode, 200);
    assert.equal((cfgRes.json() as { configured: boolean; voiceConfigured: boolean }).configured, true);
    assert.equal((cfgRes.json() as { voiceConfigured: boolean }).voiceConfigured, true);

    const tokRes = await server.inject({
      method: 'POST',
      url: '/api/devices/push-token',
      headers: { authorization: `Bearer ${token}` },
      payload: { app: 'talkbuddy', token: 'fcm-device-tok-1' },
    });
    assert.equal(tokRes.statusCode, 200);

    // Connect voice WebSocket over TCP/IP
    const ws = new WebSocket(`${baseWs}/api/apps/talkbuddy/voice`, {
      headers: { authorization: `Bearer ${token}` },
    });

    const jsonEvents: Array<Record<string, unknown>> = [];
    const binaryChunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          binaryChunks.push(Buffer.from(data as Buffer));
          return;
        }
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        jsonEvents.push(parsed);
        if (parsed.type === 'ready') resolve();
      });
    });

    const ready = jsonEvents.find((e) => e.type === 'ready') as { callId: string; appName: string };
    assert.equal(ready.appName, 'TalkBuddy');
    const liveOpts = capturedOpts as GeminiLiveConnectOptions | null;
    assert.ok(liveOpts);

    // Send 16kHz PCM audio from client -> forwarded to Gemini
    const micSample = Buffer.from([10, 20, 30, 40]);
    ws.send(micSample, { binary: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(receivedAudio.some((b) => b.equals(micSample)));

    // Unconfirmed submit_request must be rejected first
    assert.match(liveOpts.instructions, /NEVER call submit_request in the same turn/i);
    const ttsSample = Buffer.from([99, 88, 77, 66]);
    liveOpts.onEvent({ type: 'audio', pcm: ttsSample });
    liveOpts.onEvent({ type: 'transcript', role: 'user', text: 'Agrega un modo lento al tutor' });
    liveOpts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 'tc-0', name: 'submit_request', args: { text: 'Agrega un botón de modo lento al tutor', user_confirmed: false } }],
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wakes, 0);
    assert.equal(toolResults.length, 1);
    const unconfirmedRes = toolResults[0][0].result as { ok: boolean; error: string };
    assert.equal(unconfirmedRes.ok, false);
    assert.match(unconfirmedRes.error, /Confirmation required/i);
    assert.equal(listRequests(db, { appSlug: 'talkbuddy' }).length, 0);

    // Once owner confirms aloud with allow_core=true, submit_request unlocks core and queues immediately
    liveOpts.onEvent({ type: 'transcript', role: 'user', text: 'Sí, envíalo y autorizo tocar el core' });
    liveOpts.onEvent({
      type: 'tool_calls',
      calls: [
        {
          id: 'tc-1',
          name: 'submit_request',
          args: { text: 'Agrega un botón de modo lento al tutor', user_confirmed: true, allow_core: true },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(binaryChunks.some((b) => b.equals(ttsSample)));
    assert.equal(wakes, 1);
    assert.equal(toolResults.length, 2);
    const submitRes = toolResults[1][0].result as { ok: boolean; requestId: number; status: string };
    assert.equal(submitRes.ok, true);
    assert.equal(submitRes.status, 'approved');

    const reqRow = getRequest(db, submitRes.requestId);
    assert.equal(reqRow?.text, 'Agrega un botón de modo lento al tutor');
    assert.equal(reqRow?.forced, true);

    // Simulate a discarded request and verify owner can force it directly via voice decide_request(action='force')
    db.prepare(`UPDATE requests SET status = 'discarded', forced = 0, reason = 'Toca el núcleo.' WHERE id = ?`).run(
      submitRes.requestId,
    );
    const discardedRing = await push.notifyRequestEvent({
      appSlug: 'talkbuddy',
      requestId: submitRes.requestId,
      event: 'discarded',
      reason: 'Toca el núcleo.',
    });
    assert.equal(discardedRing.sent, 1);
    assert.ok(discardedRing.callId);

    liveOpts.onEvent({
      type: 'tool_calls',
      calls: [
        {
          id: 'tc-2',
          name: 'decide_request',
          args: { request_id: submitRes.requestId, action: 'force', notes: 'Usa un ícono de tortuga en la barra superior.' },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wakes, 2);
    assert.equal(toolResults.length, 3);
    const forceRes = toolResults[2][0].result as { ok: boolean; status: string };
    assert.equal(forceRes.ok, true);
    assert.equal(forceRes.status, 'approved');
    const forcedRow = getRequest(db, submitRes.requestId)!;
    assert.equal(forcedRow.forced, true);
    assert.match(forcedRow.text, /Comentarios extra: Usa un ícono de tortuga en la barra superior\./);
    assert.match(forcedRow.log, /Forzada por el dueño/);

    // Hang up cleanly and verify transcript saved
    const closed = new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
    });
    ws.send(JSON.stringify({ type: 'hangup' }));
    await closed;
    const savedCall = getVoiceCall(db, ready.callId);
    assert.equal(savedCall?.status, 'ended');
    assert.ok(savedCall?.transcript.includes('Agrega un modo lento al tutor'));

    // Also verify ring settings save cleanly
    const savedBefore = getBrainSettings(db, voiceConfig);
    assert.equal(savedBefore.ringOnBuilt, true);
    saveBrainSettings(db, { ringOnBuilt: false, ringOnFail: false, geminiVoice: 'Aoede' });
    const savedAfter = getBrainSettings(db, voiceConfig);
    assert.equal(savedAfter.ringOnBuilt, false);
    assert.equal(savedAfter.ringOnFail, false);
    assert.equal(savedAfter.geminiVoice, 'Aoede');

    // Confirm unauthenticated WebSocket upgrade is rejected
    const badStatus = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(`${baseWs}/api/apps/talkbuddy/voice`);
      badWs.on('error', () => {});
      badWs.on('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
    });
    assert.equal(badStatus, 401);
    assert.ok(baseHttp.startsWith('http://'));
    assert.equal(listRequests(db, { appSlug: 'talkbuddy' }).length, 1);
  } finally {
    await server.close();
  }
});

test('voice session auto-hangs up cleanly when agent concludes with a farewell without calling end_call', async () => {
  assert.equal(isClosingFarewell('Perfecto, ya quedó enviado. ¡Hasta luego!'), true);
  assert.equal(isClosingFarewell('Listo, nos vemos pronto.'), true);
  assert.equal(isClosingFarewell('All set, goodbye!'), true);
  assert.equal(isClosingFarewell('Ya quedó enviado, ¿necesitas algo más antes de despedirnos?'), false);
  assert.equal(isClosingFarewell('Entendido, voy a agregar un botón azul.'), false);

  const { config, db } = testSetup();
  const voiceConfig = { ...config, voice: { ...config.voice, geminiApiKey: 'fake-key' } };
  upsertApp(db, TALK_BUDDY);
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  let liveOpts: GeminiLiveConnectOptions | null = null;
  let geminiClosed = false;
  const fakeConnector = async (opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> => {
    liveOpts = opts;
    return {
      sendAudio() {},
      sendText() {},
      sendToolResults() {},
      close() {
        geminiClosed = true;
      },
    };
  };

  wss.on('connection', (ws) => {
    void runVoiceCallSession(ws, {
      db,
      config: voiceConfig,
      app: TALK_BUDDY,
      callerEmail: ALLOWED_EMAIL,
      callerName: 'Osvaldo',
      submitRequest: () => ({ ok: false, error: 'unused' }),
      connector: fakeConnector,
      farewellHangupDelayMs: 40,
    });
  });

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    const events: Array<Record<string, unknown>> = [];
    const readyPromise = new Promise<void>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        events.push(parsed);
        if (parsed.type === 'ready') resolve();
      });
    });
    const closedPromise = new Promise<void>((resolve) => client.once('close', () => resolve()));

    await readyPromise;
    assert.ok(liveOpts);
    const opts = liveOpts as GeminiLiveConnectOptions;

    opts.onEvent({ type: 'transcript', role: 'agent', text: 'Listo, ya quedó enviado.' });
    opts.onEvent({ type: 'transcript', role: 'agent', text: '¡Hasta luego!' });
    opts.onEvent({ type: 'turn_complete' });

    await closedPromise;
    assert.equal(geminiClosed, true);
    const endedEv = events.find((e) => e.type === 'ended') as { reason?: string } | undefined;
    assert.equal(endedEv?.reason, 'farewell');
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('voice session collects draft items, submits once, and runs a cancellable 5s countdown after turn_complete', async () => {
  assert.ok(!TALK_BUDDY.protectedPaths.includes('app/lib/main.dart'));
  assert.ok(!JEEP_OBD2.protectedPaths.includes('lib/main.dart'));
  assert.equal(isCountdownClosing('Listo, ya envié tus cambios. Si no necesitas nada más, cuelgo en 5 segundos.'), true);
  assert.equal(isClosingFarewell('Listo, ya envié tus cambios. Si no necesitas nada más, cuelgo en 5 segundos.'), false);
  assert.equal(isCountdownClosing('If you do not need anything else, I will hang up in 5 seconds.'), true);

  const { config, db } = testSetup();
  const voiceConfig = { ...config, voice: { ...config.voice, geminiApiKey: 'fake-key' } };
  upsertApp(db, TALK_BUDDY);
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  let liveOpts: GeminiLiveConnectOptions | null = null;
  let geminiClosed = false;
  const toolResults: Array<Array<{ id: string; name: string; result: unknown }>> = [];
  const fakeConnector = async (opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> => {
    liveOpts = opts;
    return {
      sendAudio() {},
      sendText() {},
      sendToolResults(results) {
        toolResults.push(results);
      },
      close() {
        geminiClosed = true;
      },
    };
  };

  wss.on('connection', (ws) => {
    void runVoiceCallSession(ws, {
      db,
      config: voiceConfig,
      app: TALK_BUDDY,
      callerEmail: ALLOWED_EMAIL,
      callerName: 'Osvaldo',
      submitRequest: (slug, text) => createRequest(db, { appSlug: slug, text }),
      connector: fakeConnector,
      farewellHangupDelayMs: 30,
      countdownHangupDelayMs: 140,
    });
  });

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    const events: Array<Record<string, unknown>> = [];
    const readyPromise = new Promise<void>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        events.push(parsed);
        if (parsed.type === 'ready') resolve();
      });
    });
    const closedPromise = new Promise<void>((resolve) => client.once('close', () => resolve()));

    await readyPromise;
    const opts = liveOpts!;
    assert.match(opts.instructions, /manage_draft/i);
    assert.match(opts.instructions, /5 seconds/i);

    // Owner adds 3 ideas, updates #2, and removes #1 -> live tool_event chips emitted, nothing submitted yet
    opts.onEvent({
      type: 'tool_calls',
      calls: [
        { id: 'd1', name: 'manage_draft', args: { action: 'add', item: 'Cambiar color principal a azul' } },
        { id: 'd2', name: 'manage_draft', args: { action: 'add', item: 'Agregar botón de modo lento' } },
        { id: 'd3', name: 'manage_draft', args: { action: 'add', item: 'Mostrar contador de frases' } },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    opts.onEvent({
      type: 'tool_calls',
      calls: [
        { id: 'd4', name: 'manage_draft', args: { action: 'update', index: 2, item: 'Agregar botón de modo lento con ícono de tortuga' } },
        { id: 'd5', name: 'manage_draft', args: { action: 'remove', index: 1 } },
        { id: 'd6', name: 'manage_draft', args: { action: 'list' } },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(listRequests(db, { appSlug: 'talkbuddy' }).length, 0);
    const listRes = toolResults[1][2].result as { ok: boolean; count: number; items: Array<{ index: number; text: string }> };
    assert.equal(listRes.ok, true);
    assert.equal(listRes.count, 2);
    assert.deepEqual(listRes.items, [
      { index: 1, text: 'Agregar botón de modo lento con ícono de tortuga' },
      { index: 2, text: 'Mostrar contador de frases' },
    ]);
    assert.ok(events.some((e) => e.type === 'tool_event' && e.summary === '+ #1: Cambiar color principal a azul'));
    assert.ok(events.some((e) => e.type === 'tool_event' && e.summary === '~ #2: Agregar botón de modo lento con ícono de tortuga'));
    assert.ok(events.some((e) => e.type === 'tool_event' && e.summary === '- #1: Cambiar color principal a azul'));

    // Owner confirms the compressed summary -> 1 consolidated request created, draft cleared
    opts.onEvent({
      type: 'tool_calls',
      calls: [
        {
          id: 's1',
          name: 'submit_request',
          args: {
            text: 'Agregar botón de modo lento con ícono de tortuga y mostrar un contador de frases.',
            user_confirmed: true,
          },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(listRequests(db, { appSlug: 'talkbuddy' }).length, 1);

    // Even if the model accidentally calls end_call right after submit_request, the 5s cancellable countdown is preserved
    opts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 'e1', name: 'end_call', args: { reason: 'done' } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    opts.onEvent({
      type: 'transcript',
      role: 'agent',
      text: 'Listo, ya envié tus cambios. Si no necesitas nada más, cuelgo en 5 segundos.',
    });
    opts.onEvent({ type: 'turn_complete' });

    // Owner speaks before countdown expires -> countdown is cancelled and call stays open
    await new Promise((r) => setTimeout(r, 60));
    opts.onEvent({ type: 'transcript', role: 'user', text: 'Espera, quiero agregar algo más' });
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(geminiClosed, false);
    assert.equal(client.readyState, WebSocket.OPEN);

    // Verify draft was cleared after the first submit_request
    opts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 'd7', name: 'manage_draft', args: { action: 'list' } }],
    });
    await new Promise((r) => setTimeout(r, 25));
    const afterSubmitList = toolResults[toolResults.length - 1][0].result as { count: number };
    assert.equal(afterSubmitList.count, 0);

    // Owner submits a second consolidated request (falling back to draft text) and stays silent -> hangs up after countdown
    opts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 'd8', name: 'manage_draft', args: { action: 'add', item: 'Hacer el botón de micrófono más grande' } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    opts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 's2', name: 'submit_request', args: { text: '', user_confirmed: true } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    const startedAt = Date.now();
    opts.onEvent({
      type: 'transcript',
      role: 'agent',
      text: 'Listo, ya envié ese cambio también. Si no necesitas nada más, cuelgo en 5 segundos.',
    });
    opts.onEvent({ type: 'turn_complete' });

    await closedPromise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 100, `expected countdown delay >= 100ms, got ${elapsedMs}ms`);
    assert.equal(geminiClosed, true);
    const endedEv = events.find((e) => e.type === 'ended') as { reason?: string } | undefined;
    assert.equal(endedEv?.reason, 'request_submitted');
    const reqs = listRequests(db, { appSlug: 'talkbuddy' });
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].text, 'Hacer el botón de micrófono más grande');
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('disconnecting with unconfirmed draft items discards them without submitting any request', async () => {
  const { config, db } = testSetup();
  const voiceConfig = { ...config, voice: { ...config.voice, geminiApiKey: 'fake-key' } };
  upsertApp(db, TALK_BUDDY);
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  let liveOpts: GeminiLiveConnectOptions | null = null;
  const fakeConnector = async (opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> => {
    liveOpts = opts;
    return { sendAudio() {}, sendText() {}, sendToolResults() {}, close() {} };
  };

  wss.on('connection', (ws) => {
    void runVoiceCallSession(ws, {
      db,
      config: voiceConfig,
      app: TALK_BUDDY,
      callerEmail: ALLOWED_EMAIL,
      callerName: 'Osvaldo',
      submitRequest: (slug, text) => createRequest(db, { appSlug: slug, text }),
      connector: fakeConnector,
    });
  });

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    await new Promise<void>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as { type?: string };
        if (parsed.type === 'ready') resolve();
      });
    });

    liveOpts!.onEvent({
      type: 'tool_calls',
      calls: [{ id: 'd1', name: 'manage_draft', args: { action: 'add', item: 'Idea sin confirmar' } }],
    });
    await new Promise((r) => setTimeout(r, 30));
    client.close();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(listRequests(db, { appSlug: 'talkbuddy' }).length, 0);
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('countdown waits for buffered 24kHz PCM audio playback to finish and ignores stale pre-response turn_complete', async () => {
  const { config, db } = testSetup();
  const voiceConfig = { ...config, voice: { ...config.voice, geminiApiKey: 'fake-key' } };
  upsertApp(db, TALK_BUDDY);
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  let liveOpts: GeminiLiveConnectOptions | null = null;
  const fakeConnector = async (opts: GeminiLiveConnectOptions): Promise<GeminiLiveSession> => {
    liveOpts = opts;
    return { sendAudio() {}, sendText() {}, sendToolResults() {}, close() {} };
  };

  wss.on('connection', (ws) => {
    void runVoiceCallSession(ws, {
      db,
      config: voiceConfig,
      app: TALK_BUDDY,
      callerEmail: ALLOWED_EMAIL,
      callerName: 'Osvaldo',
      submitRequest: (slug, text) => createRequest(db, { appSlug: slug, text }),
      connector: fakeConnector,
      countdownHangupDelayMs: 120,
      playbackMarginMs: 40,
    });
  });

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    await new Promise<void>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', (data, isBinary) => {
        if (isBinary) return;
        const parsed = JSON.parse(data.toString('utf8')) as { type?: string };
        if (parsed.type === 'ready') resolve();
      });
    });
    const closedPromise = new Promise<void>((resolve) => client.once('close', () => resolve()));

    const opts = liveOpts!;
    opts.onEvent({
      type: 'tool_calls',
      calls: [{ id: 's1', name: 'submit_request', args: { text: 'Cambiar color de botones', user_confirmed: true } }],
    });
    await new Promise((r) => setTimeout(r, 25));

    // A stale turn_complete before the agent speaks the confirmation must NOT start the countdown
    opts.onEvent({ type: 'turn_complete' });
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(client.readyState, WebSocket.OPEN);

    // Agent streams 400ms of 24kHz 16-bit mono PCM (48 bytes/ms * 400ms = 19,200 bytes) in one burst + turn_complete
    const startedAt = Date.now();
    opts.onEvent({ type: 'audio', pcm: Buffer.alloc(48 * 400) });
    opts.onEvent({ type: 'transcript', role: 'agent', text: 'Listo, si no necesitas nada más cuelgo en 5 segundos.' });
    opts.onEvent({ type: 'turn_complete' });

    await closedPromise;
    const elapsedMs = Date.now() - startedAt;
    // Must wait for 400ms audio + 40ms margin + 120ms countdown (~560ms total), not cut off after 120ms
    assert.ok(elapsedMs >= 480, `expected audio drain + countdown >= 480ms, got ${elapsedMs}ms`);
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
