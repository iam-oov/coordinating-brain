import { JEEP_OBD2, TALK_BUDDY } from './apps.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createGoogleCodeExchange, createGoogleVerifier } from './google.ts';
import type { GoogleAuth } from './google.ts';
import { createPushNotifier } from './push/fcm.ts';
import { buildServer } from './server.ts';
import { listApps, requeueStuck, upsertApp } from './store.ts';
import { DynamicAgentRunner } from './worker/dynamicRunner.ts';
import { brainSecretPaths } from './worker/runner.ts';
import { DirectSandbox, SystemdSandbox } from './worker/sandbox.ts';
import type { WorkerHandle } from './worker/worker.ts';
import { startWorker } from './worker/worker.ts';

const config = loadConfig();
const db = openDb(config.dbPath);

if (listApps(db).length === 0) {
  upsertApp(db, JEEP_OBD2);
  upsertApp(db, TALK_BUDDY);
  console.log('Registered default apps: jeep-obd2, talkbuddy.');
}

const requeued = requeueStuck(db);
if (requeued) console.log(`${requeued} request(s) left running by a previous crash were queued again.`);

const { webClientId, webClientSecret } = config.google;
let google: GoogleAuth | undefined;
if (webClientId && webClientSecret) {
  google = {
    clientId: webClientId,
    verifier: createGoogleVerifier(webClientId),
    exchange: createGoogleCodeExchange(webClientId, webClientSecret),
  };
} else {
  console.warn('GOOGLE_WEB_CLIENT_ID or GOOGLE_WEB_CLIENT_SECRET is missing: sign-in is disabled.');
}
if (config.allowedEmails.length === 0) console.warn('ALLOWED_EMAILS is empty: nobody can sign in.');

const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
const push = createPushNotifier(db, config);
let worker: WorkerHandle | null = null;
if (config.workerEnabled && !config.sandbox) {
  console.warn('SANDBOX is not set (systemd or none): the worker stays off.');
} else if (config.workerEnabled) {
  if (config.claude.bare && !apiKey) console.warn('ANTHROPIC_API_KEY is missing: Claude Code runs will fail in --bare mode.');
  const secrets = brainSecretPaths(config, process.env.HOME ?? '/nonexistent', process.cwd());
  const sharedCaches = process.env.PUB_CACHE ? [process.env.PUB_CACHE] : [];
  const sandbox = config.sandbox === 'systemd' ? new SystemdSandbox(config.sandboxDir, 'systemctl', sharedCaches) : new DirectSandbox();
  if (config.sandbox === 'none') console.warn('SANDBOX=none: the AI-written tests run without isolation.');
  worker = startWorker(
    { db, config, sandbox, push, runner: new DynamicAgentRunner(db, config, apiKey, secrets) },
    config.workerPollMs,
  );
}

const server = buildServer({ config, db, google, push, wakeWorker: () => worker?.wake() });
await server.listen({ port: config.port, host: config.host });
console.log(
  `coordinating-brain listening on http://${config.host}:${config.port} (worker ${worker ? 'on' : 'off'}, push ${push.enabled ? 'fcm' : 'off'}, voice ${config.voice.geminiApiKey ? 'gemini-live' : 'off'})`,
);

async function shutdown(signal: string) {
  console.log(`${signal}: shutting down after the current request…`);
  await server.close();
  await worker?.stop();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
