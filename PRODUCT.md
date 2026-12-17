# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Whitelisted owner(s):** authorized Google account(s) listed in `ALLOWED_EMAILS`. Uses `/admin`, the Android app mailbox, or Gemini Live voice calls to send ideas (defaulting to GitHub Issues for Idea Judge / Feature Builder in Orca), optionally execute requests directly in Cerebro's worker, inspect logs, force core-unlocked retries, revert builds, and tune the coding agent and budget.
- **Public visitors:** can view `/`, `/apps/:slug`, and `/privacy`, and download the latest published APK from `/apps/:slug/apk` without signing in.

## Product Purpose

Cerebro is the 24/7 intake, APK publishing, and fallback execution backend for personal Android apps. By default, ideas become GitHub Issues in the target repo for interactive review (`Idea Judge`) and PR implementation (`Feature Builder`) in Orca; merged `main` commits trigger automatic APK builds via GitHub webhooks. When Orca is unavailable or speed matters, the owner can execute any request directly in Cerebro's local coding agent (`Claude Code` or `Antigravity CLI`).

## Operating Context

- Request lifecycle: `issue` (sent to GitHub Issue for Idea Judge), `approved` (queued for local worker or `sync_build`), `running` (building), `built`, `failed`, `discarded`.
- Request kinds: `change`, `revert`, `sync_build` (webhook-triggered APK build of an external `main` commit without re-running `testCmd`).
- Protected core files (`lib/core/`), `pubspec.yaml`, and `AndroidManifest.xml` stay guarded in local AI runs unless forced (`allowCore` / Force with notes).
- The owner receives FCM ring calls or silent notifications when a build finishes, fails, or is discarded, and can talk to Cerebro by voice (Gemini Live).
- Apps today: Jeep OBD2 and TalkBuddy, building linearly on `main`.
