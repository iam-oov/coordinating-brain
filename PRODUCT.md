# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Whitelisted owner(s):** authorized Google account(s) listed in `ALLOWED_EMAILS`. Uses `/admin`, the Android app mailbox, or Gemini Live voice calls to queue improvements, inspect logs, force core-unlocked retries, revert builds, and tune the coding agent and budget.
- **Public visitors:** can view `/`, `/apps/:slug`, and `/privacy`, and download the latest published APK from `/apps/:slug/apk` without signing in.

## Product Purpose

Cerebro turns improvement ideas from its whitelisted owner into verified Android builds. A coding agent (Claude Code or Antigravity CLI) implements each queued request, the worker verifies it (diff gate, sandboxed tests, build) and publishes the APK directly from `main`.

## Operating Context

- Request lifecycle: `approved` (queued), `running` (building), `built`, `failed`, `discarded`.
- Requests queue directly as `approved` (FIFO, multiple open requests allowed per app, up to 2000 characters).
- Protected core files (`lib/core/`, `lib/main.dart`), `pubspec.yaml`, and `AndroidManifest.xml` stay guarded unless forced (`allowCore` / Force with notes).
- The owner receives FCM ring calls or silent notifications when a build finishes, fails, or is discarded, and can talk to Cerebro by voice (Gemini Live).
- Apps today: Jeep OBD2 and TalkBuddy, building linearly on `main`.
