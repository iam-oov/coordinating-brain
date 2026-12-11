import crypto from 'node:crypto';
import fs from 'node:fs';

import { SignJWT, importPKCS8 } from 'jose';

import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { createVoiceCall, deletePushToken, getApp, getBrainSettings, listPushTokens } from '../store.ts';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const INCOMING_CALL_TTL_SEC = 60;

const APP_ANDROID_PACKAGES: Record<string, string> = {
  talkbuddy: 'ai.talkbuddy.talkbuddy',
  'jeep-obd2': 'com.valdoh.jeep_obd2',
};

export interface FcmClientConfig {
  provider: 'fcm';
  projectId: string;
  applicationId: string;
  apiKey: string;
  senderId: string;
}

export interface FcmPushResult {
  ok: boolean;
  unregistered: boolean;
  error?: string;
}

export interface PushSender {
  send(
    token: string,
    data: Record<string, string>,
    opts: { highPriority: boolean; ttlSeconds: number; collapseKey?: string },
  ): Promise<FcmPushResult>;
}

interface ServiceAccountJson {
  project_id?: string;
  client_email?: string;
  private_key?: string;
  token_uri?: string;
}

interface GoogleServicesJson {
  project_info?: {
    project_id?: string;
    project_number?: string;
  };
  client?: Array<{
    client_info?: {
      mobilesdk_app_id?: string;
      android_client_info?: {
        package_name?: string;
      };
    };
    api_key?: Array<{ current_key?: string }>;
  }>;
}

export function parseGoogleServicesClientConfig(filePath: string, appSlug: string): FcmClientConfig | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as GoogleServicesJson;
  const projectId = parsed.project_info?.project_id?.trim() ?? '';
  const senderId = parsed.project_info?.project_number?.trim() ?? '';
  const clients = parsed.client ?? [];
  if (!projectId || !senderId || clients.length === 0) return null;

  const expectedPkg = APP_ANDROID_PACKAGES[appSlug];
  const matched =
    (expectedPkg ? clients.find((c) => c.client_info?.android_client_info?.package_name === expectedPkg) : undefined) ??
    (clients.length === 1 ? clients[0] : undefined);
  if (!matched) return null;

  const applicationId = matched.client_info?.mobilesdk_app_id?.trim() ?? '';
  const apiKey = matched.api_key?.[0]?.current_key?.trim() ?? '';
  if (!applicationId || !apiKey) return null;

  return { provider: 'fcm', projectId, applicationId, apiKey, senderId };
}

export class FcmHttpV1Sender implements PushSender {
  private readonly sa: Required<Pick<ServiceAccountJson, 'project_id' | 'client_email' | 'private_key'>> & {
    token_uri: string;
  };
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private accessToken?: { value: string; expiresAt: number };

  constructor(
    serviceAccountFile: string,
    opts: { apiBase?: string; fetchImpl?: typeof fetch } = {},
  ) {
    const raw = JSON.parse(fs.readFileSync(serviceAccountFile, 'utf8')) as ServiceAccountJson;
    if (!raw.project_id || !raw.client_email || !raw.private_key) {
      throw new Error('FCM service account JSON must contain project_id, client_email, and private_key');
    }
    this.sa = {
      project_id: raw.project_id,
      client_email: raw.client_email,
      private_key: raw.private_key,
      token_uri: raw.token_uri ?? 'https://oauth2.googleapis.com/token',
    };
    this.apiBase = (opts.apiBase ?? 'https://fcm.googleapis.com').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async accessTokenValue(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > Date.now() + 60_000) {
      return this.accessToken.value;
    }
    const key = await importPKCS8(this.sa.private_key, 'RS256');
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.sa.client_email)
      .setAudience(this.sa.token_uri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);

    const res = await this.fetchImpl(this.sa.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    if (!res.ok) {
      throw new Error(`FCM OAuth token exchange failed: ${res.status}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    this.accessToken = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return body.access_token;
  }

  async send(
    token: string,
    data: Record<string, string>,
    opts: { highPriority: boolean; ttlSeconds: number; collapseKey?: string },
  ): Promise<FcmPushResult> {
    let bearerToken: string;
    try {
      bearerToken = await this.accessTokenValue();
    } catch (e) {
      return { ok: false, unregistered: false, error: String(e) };
    }
    const payload = {
      message: {
        token,
        data,
        android: {
          priority: opts.highPriority ? 'HIGH' : 'NORMAL',
          ttl: `${opts.ttlSeconds}s`,
          ...(opts.collapseKey ? { collapse_key: opts.collapseKey } : {}),
        },
      },
    };
    const res = await this.fetchImpl(`${this.apiBase}/v1/projects/${this.sa.project_id}/messages:send`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) return { ok: true, unregistered: false };
    const text = await res.text();
    const unregistered = res.status === 404 || text.includes('UNREGISTERED');
    if (res.status === 401) this.accessToken = undefined;
    return { ok: false, unregistered, error: `${res.status} ${text.slice(0, 240)}` };
  }
}

export type RequestNotifyEvent = 'built' | 'failed' | 'discarded' | 'review';

export interface RequestNotifyInput {
  userId: number | null;
  appSlug: string;
  requestId: number;
  event: RequestNotifyEvent;
  reason: string;
  versionCode?: number | null;
}

export interface PushNotifier {
  readonly enabled: boolean;
  clientConfig(appSlug: string): FcmClientConfig | null;
  notifyRequestEvent(input: RequestNotifyInput): Promise<{ sent: number; callId?: string }>;
}

export function createPushNotifier(
  db: Db,
  config: Config,
  overrides: { sender?: PushSender | null; clientConfigResolver?: (appSlug: string) => FcmClientConfig | null } = {},
): PushNotifier {
  let sender: PushSender | null = overrides.sender ?? null;
  if (overrides.sender === undefined && config.fcm.serviceAccountFile && fs.existsSync(config.fcm.serviceAccountFile)) {
    sender = new FcmHttpV1Sender(config.fcm.serviceAccountFile);
  }
  const resolveClient =
    overrides.clientConfigResolver ?? ((appSlug: string) => parseGoogleServicesClientConfig(config.fcm.googleServicesFile, appSlug));

  return {
    get enabled() {
      return sender !== null;
    },

    clientConfig(appSlug: string): FcmClientConfig | null {
      return resolveClient(appSlug);
    },

    async notifyRequestEvent(input: RequestNotifyInput): Promise<{ sent: number; callId?: string }> {
      if (!sender || input.userId === null) return { sent: 0 };
      const tokens = listPushTokens(db, input.userId, input.appSlug);
      if (tokens.length === 0) return { sent: 0 };

      const settings = getBrainSettings(db, config);
      const shouldRing =
        (input.event === 'built' && settings.ringOnBuilt) ||
        ((input.event === 'failed' || input.event === 'discarded' || input.event === 'review') && settings.ringOnReviewOrFail);

      const appName = getApp(db, input.appSlug)?.name ?? input.appSlug;
      const summary = input.reason.trim().slice(0, 220);

      let data: Record<string, string>;
      let callId: string | undefined;
      let highPriority = false;
      let ttlSeconds = 300;

      if (shouldRing) {
        callId = crypto.randomUUID();
        const expiresAt = Date.now() + INCOMING_CALL_TTL_SEC * 1000;
        createVoiceCall(db, {
          id: callId,
          appSlug: input.appSlug,
          userId: input.userId,
          requestId: input.requestId,
          direction: 'inbound',
          triggerEvent: input.event,
          reason: summary,
          status: 'ringing',
        });
        highPriority = true;
        ttlSeconds = INCOMING_CALL_TTL_SEC;
        data = {
          type: 'incoming_call',
          callId,
          appSlug: input.appSlug,
          appName,
          requestId: String(input.requestId),
          event: input.event,
          reason: summary,
          expiresAt: String(expiresAt),
        };
      } else if (input.event === 'built') {
        data = {
          type: 'build_ready',
          appSlug: input.appSlug,
          appName,
          requestId: String(input.requestId),
          versionCode: String(input.versionCode ?? ''),
          reason: summary,
        };
      } else {
        return { sent: 0 };
      }

      let sent = 0;
      for (const entry of tokens) {
        const res = await sender.send(entry.token, data, {
          highPriority,
          ttlSeconds,
          collapseKey: shouldRing ? `call_${input.appSlug}` : `build_${input.appSlug}`,
        });
        if (res.ok) {
          sent++;
        } else if (res.unregistered) {
          deletePushToken(db, entry.token);
        }
      }
      return { sent, callId };
    },
  };
}
