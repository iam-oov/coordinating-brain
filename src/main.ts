import { JEEP_OBD2, TALK_BUDDY } from './apps.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createGitHubClient } from './github.ts';
import { createGoogleCodeExchange, createGoogleVerifier } from './google.ts';
import type { GoogleAuth } from './google.ts';
import { createPushNotifier } from './push/fcm.ts';
import { buildServer } from './server.ts';
import { recoverStuckRequests, upsertApp } from './store.ts';
import { DynamicAgentRunner } from './worker/dynamicRunner.ts';
import { brainSecretPaths } from './worker/runner.ts';
import { DirectSandbox, SystemdSandbox } from './worker/sandbox.ts';
import type { WorkerHandle } from './worker/worker.ts';
import { startWorker } from './worker/worker.ts';

const config = loadConfig();
const db = openDb(config.dbPath);

upsertApp(db, JEEP_OBD2);
upsertApp(db, TALK_BUDDY);

const recovered = recoverStuckRequests(db);
if (recovered.requeued) {
  console.log(`${recovered.requeued} pushed request(s) left running by a previous crash were queued again for APK publish.`);
}
if (recovered.failed) {
  console.log(`${recovered.failed} in-flight request(s) left running by a previous crash were marked failed.`);
}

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
const github = createGitHubClient(config.github);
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
    { db, config, sandbox, push, github, runner: new DynamicAgentRunner(db, config, apiKey, secrets) },
    config.workerPollMs,
  );
}

const server = buildServer({
  config,
  db,
  google,
  push,
  github,
  wakeWorker: () => worker?.wake(),
  abortWorker: (id, reason) => worker?.abort(id, reason) ?? false,
});
await server.listen({ port: config.port, host: config.host });
console.log(
  `coordinating-brain listening on http://${config.host}:${config.port} (worker ${worker ? 'on' : 'off'}, push ${push.enabled ? 'fcm' : 'off'}, voice ${config.voice.geminiApiKey ? 'gemini-live' : 'off'}, github-issues ${github.enabled ? 'on' : 'off'}, webhook ${config.github.webhookSecret ? 'on' : 'off'})`,
);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: shutting down and aborting any active unpushed build…`);
  await server.close();
  await worker?.stop({ abortActive: true });
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
