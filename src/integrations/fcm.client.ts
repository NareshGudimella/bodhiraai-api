import { createHash, createSign } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { IntegrationSettingsService } from './integration-settings.service';
import { isConfigured, type FirebaseConfig } from './integrations';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** The parts of a service account key file the client uses; throws a readable Error when invalid. */
export function parseServiceAccount(json: string) {
  let k: unknown;
  try {
    k = JSON.parse(json);
  } catch {
    throw new Error('The service account is not valid JSON.');
  }
  const o = (k && typeof k === 'object' ? k : {}) as Record<string, unknown>;
  if (
    o.type !== 'service_account' ||
    typeof o.client_email !== 'string' ||
    !o.client_email ||
    typeof o.private_key !== 'string' ||
    !o.private_key
  )
    throw new Error(
      'The service account must be a Firebase key file (type service_account, with client_email and private_key).',
    );
  return {
    client_email: o.client_email,
    private_key: o.private_key,
    project_id: typeof o.project_id === 'string' ? o.project_id : null,
  };
}

const b64 = (v: object | Buffer) =>
  (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString(
    'base64url',
  );

/** A self-signed RS256 JWT for Google's OAuth token endpoint. */
export function signJwt(email: string, privateKey: string, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600,
  })}`;
  const sig = createSign('RSA-SHA256').update(head).sign(privateKey);
  return `${head}.${b64(sig)}`;
}

/** 'invalid': FCM says this registration token is dead (delete it). */
export type SendResult = 'sent' | 'invalid';

/**
 * not in legacy (2026-12-06): push notifications through Firebase Cloud
 * Messaging HTTP v1, with no SDK. Settings: Integrations → Firebase.
 */
@Injectable()
export class FcmClient {
  /** shortcut: per-process OAuth token cache (an hour's token, refetched per instance); fine, it is only a cache. */
  private cached: { key: string; token: string; until: number } | null = null;

  constructor(private readonly settings: IntegrationSettingsService) {}

  /** The settings when Firebase is enabled and complete, else null. */
  async active(): Promise<FirebaseConfig | null> {
    const cfg = await this.settings.get('firebase');
    return isConfigured('firebase', cfg) ? cfg : null;
  }

  /** An OAuth access token for FCM; throws (without secrets) when Google refuses the key. */
  async accessToken(cfg: FirebaseConfig): Promise<string> {
    const raw = cfg.service_account ?? '';
    const key = createHash('sha256').update(raw).digest('hex');
    if (this.cached?.key === key && this.cached.until > Date.now())
      return this.cached.token;
    const sa = parseServiceAccount(raw);
    let assertion: string;
    try {
      assertion = signJwt(sa.client_email, sa.private_key);
    } catch {
      throw new Error('The private key in the service account is not usable.');
    }
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    } | null;
    if (!res.ok || !json?.access_token)
      throw new Error(
        `Google OAuth: HTTP ${res.status} ${json?.error ?? ''} ${json?.error_description ?? ''}`.trim(),
      );
    // Refetch 5 minutes before it expires.
    this.cached = {
      key,
      token: json.access_token,
      until: Date.now() + ((json.expires_in ?? 3600) - 300) * 1000,
    };
    return json.access_token;
  }

  /** Proves the saved key works (the panel's Test button). */
  async test(cfg: FirebaseConfig) {
    this.cached = null;
    await this.accessToken(cfg);
    return `Google accepted the service account (${parseServiceAccount(cfg.service_account ?? '').client_email}).`;
  }

  /** Sends one push; throws on errors other than a dead token (the token is never in the message). */
  async send(
    cfg: FirebaseConfig,
    token: string,
    title: string,
    body: string,
    data: Record<string, string>,
  ): Promise<SendResult> {
    const access = await this.accessToken(cfg);
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${cfg.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            data,
            android: {
              priority: 'HIGH',
              notification: { channel_id: 'default', sound: 'default' },
            },
            apns: { payload: { aps: { sound: 'default' } } },
          },
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.ok) return 'sent';
    const err = (
      (await res.json().catch(() => null)) as {
        error?: {
          status?: string;
          message?: string;
          details?: {
            errorCode?: string;
            fieldViolations?: { field?: string }[];
          }[];
        };
      } | null
    )?.error;
    const unregistered =
      res.status === 404 ||
      err?.status === 'NOT_FOUND' ||
      err?.details?.some((d) => d.errorCode === 'UNREGISTERED');
    const badToken =
      err?.status === 'INVALID_ARGUMENT' &&
      (/registration token/i.test(err.message ?? '') ||
        err.details?.some((d) =>
          d.fieldViolations?.some((f) => f.field === 'message.token'),
        ));
    if (unregistered || badToken) return 'invalid';
    if (res.status === 401) this.cached = null;
    throw new Error(`FCM: HTTP ${res.status} ${err?.status ?? ''}`.trim());
  }
}
