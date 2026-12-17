# coordinating-brain

Personal backend that receives improvement requests from whitelisted Google account(s), implements them with Claude Code or Antigravity CLI, verifies and builds the app in a sandbox, pushes directly to `main`, and publishes the updated APK.

## How it works

```
 app / voice / console          worker                          GitHub + APKs
┌──────────────────────┐     ┌───────────────────────────┐     ┌──────────────────────┐
│ whitelisted account  │     │ AI agent edits files      │     │ commit pushed to     │
│ signs in with Google │ ──▶ │ diff gate · tests · build │ ──▶ │ main · APK published │
│ and queues a request │     │ up to 3 attempts (FIFO)   │     │ + FCM ring / push    │
└──────────────────────┘     └───────────────────────────┘     └──────────────────────┘
```

1. **Access.** Only Google accounts listed in `ALLOWED_EMAILS` (with fallback to `ADMIN_EMAILS`) can sign in on the web console, mobile API, or voice WebSocket. Public app pages (`/`, `/apps/:slug`, `/apps/:slug/apk`, `/privacy`) stay open without login.
2. **Queueing.** Every request goes straight to `approved` and runs sequentially (FIFO) in the worker. Multiple requests can be queued back-to-back for the same app (up to 2000 characters each).
3. **Implementation.** The worker clones `app.branch` (`main`) and runs Claude Code (`claude -p --bare` with file tools only) or Antigravity CLI (`agy -p --sandbox`).
4. **Diff gate.** Only the app's allowed folders (`lib/`, `test/`, `assets/`), minus its **protected core** (`lib/core/`, `test/core/`, `lib/main.dart`); never `android/`, `ios/`, `pubspec.*`, CI, `CLAUDE.md`, secrets, or key files; at most 800 changed lines; no binary files; no secrets or `Process.run`.
5. **Forcing.** A failed or discarded request can be forced from `/admin`, the mobile API, or voice (optionally with extra notes), or submitted directly with `allowCore`. Forcing unlocks `protectedPaths`, `pubspec.yaml`, and `AndroidManifest.xml` while keeping Gradle, signing, CI, and secret blocks intact.
6. **Verification & publish.** The worker runs `prepareCmd`, sandboxed `testCmd`, and `buildCmd` (up to 3 attempts), bumps `versionCode`, commits, pushes to `main` (rebasing if `main` moved), and publishes the APK under `data/apks/<slug>/`.
7. **Rollback & restarts.** Any published build can be reverted with one click from `/admin` (`git revert` + new APK). The pushed SHA is recorded on the request so a restart never calls the AI twice.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/login/google` | Google ID token (whitelisted) | Session token and all registered apps |
| GET | `/api/apps` | bearer | Registered apps and latest `main` APK |
| GET | `/api/apps/:slug/requests` | bearer | Recent requests for an app |
| POST | `/api/apps/:slug/requests` | bearer | Queue a new request `{ "text": "…", "allowCore"?: boolean }` |
| POST | `/api/apps/:slug/requests/:id/force` | bearer | Force a failed/discarded request `{ "notes"?: "…" }` |
| POST | `/api/apps/:slug/download-link` | bearer | One-time URL (10 min) to download the latest APK |
| GET | `/api/push/config?app=:slug` | bearer | FCM client config and voice status |
| POST | `/api/devices/push-token` | bearer | Register FCM token for an app |
| POST | `/api/calls/:id/decline` | bearer | Decline an incoming voice call |
| GET | `/api/apps/:slug/calls` | bearer | Recent voice calls for an app |
| WSS | `/api/apps/:slug/voice` | bearer / `?token=` | Bidirectional Gemini Live voice call |
| GET | `/admin` | cookie | Unified console: submit ideas, queue, history, builds, settings |
| GET | `/apks/:slug/latest.apk` | cookie or `?dl=` | Latest APK for an app |
| GET | `/apps/:slug` / `/apps/:slug/apk` | public | App info page and public APK download |
| GET | `/health` | — | Liveness |

## Run locally

Requires Node 24+ (uses built-in `node:sqlite` and TypeScript type stripping).

```
npm install
npm test
cp .env.example .env            # set GOOGLE_* and ALLOWED_EMAILS; WORKER_ENABLED=0 to skip worker
npm run cli -- app:jeep         # register jeep-obd2
npm run cli -- app:talkbuddy    # register talkbuddy
node --env-file=.env src/main.ts
```

CLI commands: `app:jeep`, `app:talkbuddy`, `app:list`, `build:import`.
