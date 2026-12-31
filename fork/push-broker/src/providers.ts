/* oxlint-disable effecttsgo/global-fetch -- standalone Cloudflare Worker without Effect runtime */
import {
  MAX_SUMMARY_TEXT_LENGTH,
  aggregateExpiresAt,
  truncateText,
  type AgentActivityAggregateState,
  type AgentActivityAlert,
  type ApnsEnvironment,
  type ApnsNotificationPayload,
} from "./activity.ts";

const LIVE_ACTIVITY_NAME = "AgentActivity";
const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;
const MAX_LIVE_ACTIVITY_PAYLOAD_BYTES = 4096;
const MIN_FITTED_TEXT_LENGTH = 8;

const PERMANENT_APNS_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function pemToBytes(pem: string): Uint8Array {
  const clean = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----|\s/g, "");
  return Uint8Array.from(atob(clean), (char) => char.charCodeAt(0));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  if (aBytes.byteLength !== bBytes.byteLength) return false;
  return crypto.subtle.timingSafeEqual(aBytes, bBytes);
}

export interface ApnsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: string;
}

let cachedApnsJwt: {
  readonly key: string;
  readonly jwt: string;
  readonly expiresAt: number;
} | null = null;

async function getApnsJwt(config: ApnsConfig, nowSeconds: number): Promise<string> {
  const cacheKey = `${config.teamId}:${config.keyId}`;
  if (cachedApnsJwt && cachedApnsJwt.key === cacheKey && nowSeconds < cachedApnsJwt.expiresAt) {
    return cachedApnsJwt.jwt;
  }
  const encoder = new TextEncoder();
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "ES256", kid: config.keyId })));
  const payload = base64Url(
    encoder.encode(JSON.stringify({ iss: config.teamId, iat: nowSeconds })),
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(config.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(signingInput),
  );
  const jwt = `${signingInput}.${base64Url(new Uint8Array(signature))}`;
  // APNs tokens are valid for up to 60 minutes; rotate at 45 minutes.
  cachedApnsJwt = { key: cacheKey, jwt, expiresAt: nowSeconds + 45 * 60 };
  return jwt;
}

function staleDateSeconds(state: AgentActivityAggregateState, nowSeconds: number): number {
  const staleAt = nowSeconds + STALE_AFTER_SECONDS;
  if (state.activities.some((row) => row.phase === "running" || row.phase === "starting")) {
    return staleAt;
  }
  const expiresAtSeconds = Math.floor(aggregateExpiresAt(state) / 1_000);
  return expiresAtSeconds > staleAt ? expiresAtSeconds : staleAt;
}

function buildLiveActivityPayload(input: {
  readonly event: "update" | "end";
  readonly state: AgentActivityAggregateState | null;
  readonly alert?: AgentActivityAlert | null;
  readonly nowEpochSeconds: number;
}): unknown {
  const contentState = input.state
    ? { name: LIVE_ACTIVITY_NAME, props: JSON.stringify(input.state) }
    : undefined;
  const alertDict = input.alert
    ? { title: input.alert.title, body: input.alert.body, sound: "default" }
    : undefined;

  if (input.event === "end") {
    return {
      aps: {
        timestamp: input.nowEpochSeconds,
        event: "end",
        ...(contentState ? { "content-state": contentState } : {}),
        ...(alertDict ? { alert: alertDict } : {}),
        "dismissal-date":
          input.nowEpochSeconds +
          (input.state ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
      },
    };
  }

  return {
    aps: {
      timestamp: input.nowEpochSeconds,
      event: "update",
      ...(alertDict ? { alert: alertDict } : {}),
      "content-state": contentState,
      "stale-date": staleDateSeconds(input.state!, input.nowEpochSeconds),
    },
  };
}

function fitLiveActivityPayload(input: {
  readonly event: "update" | "end";
  readonly state: AgentActivityAggregateState | null;
  readonly alert?: AgentActivityAlert | null;
  readonly nowEpochSeconds: number;
}): unknown {
  let payload = buildLiveActivityPayload(input);
  if (!input.state) return payload;
  const encoder = new TextEncoder();
  const fits = (candidate: unknown) =>
    encoder.encode(JSON.stringify(candidate)).byteLength <= MAX_LIVE_ACTIVITY_PAYLOAD_BYTES;

  let rowCount = input.state.activities.length;
  let maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
  while (!fits(payload) && (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)) {
    if (maxTextLength > MIN_FITTED_TEXT_LENGTH) {
      maxTextLength = Math.floor(maxTextLength * 0.8);
    } else {
      rowCount -= 1;
      maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
    }
    payload = buildLiveActivityPayload({
      ...input,
      state: {
        ...input.state,
        activities: input.state.activities.slice(0, rowCount).map((row) => ({
          ...row,
          projectTitle: truncateText(row.projectTitle, maxTextLength),
          threadTitle: truncateText(row.threadTitle, maxTextLength),
          modelTitle: truncateText(row.modelTitle, maxTextLength),
        })),
      },
      alert: input.alert
        ? {
            title: truncateText(input.alert.title, maxTextLength),
            body: truncateText(input.alert.body, maxTextLength),
          }
        : null,
    });
  }
  return payload;
}

export interface ApnsSendResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason?: string;
  readonly permanentTokenFailure: boolean;
}

const APNS_TOKEN_PATTERN = /^[0-9a-fA-F]{64,200}$/;

async function sendApns(input: {
  readonly config: ApnsConfig;
  readonly environment: ApnsEnvironment;
  readonly token: string;
  readonly topic: string;
  readonly pushType: "alert" | "liveactivity" | "background";
  readonly priority: "5" | "10";
  readonly payload: unknown;
  readonly nowEpochSeconds: number;
}): Promise<ApnsSendResult> {
  if (!APNS_TOKEN_PATTERN.test(input.token)) {
    return { ok: false, status: 400, reason: "BadDeviceToken", permanentTokenFailure: true };
  }
  const jwt = await getApnsJwt(input.config, input.nowEpochSeconds);
  const host =
    input.environment === "production"
      ? "https://api.push.apple.com"
      : "https://api.sandbox.push.apple.com";
  const response = await fetch(`${host}/3/device/${encodeURIComponent(input.token)}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${jwt}`,
      "apns-priority": input.priority,
      "apns-push-type": input.pushType,
      "apns-topic": input.topic,
      "content-type": "application/json",
    },
    body: JSON.stringify(input.payload),
    signal: AbortSignal.timeout(10_000),
  });
  let reason: string | undefined;
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    try {
      const parsed = JSON.parse(text) as { reason?: string };
      reason = parsed.reason ?? (text || undefined);
    } catch {
      reason = text || undefined;
    }
  }
  const permanentTokenFailure =
    !response.ok &&
    (response.status === 410 ||
      (response.status === 400 &&
        reason !== undefined &&
        PERMANENT_APNS_TOKEN_REASONS.has(reason)));
  return {
    ok: response.ok,
    status: response.status,
    ...(reason ? { reason } : {}),
    permanentTokenFailure,
  };
}

export async function sendApnsLiveActivity(input: {
  readonly config: ApnsConfig;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly token: string;
  readonly event: "update" | "end";
  readonly state: AgentActivityAggregateState | null;
  readonly alert?: AgentActivityAlert | null;
  readonly nowEpochSeconds: number;
}): Promise<ApnsSendResult> {
  return sendApns({
    config: input.config,
    environment: input.environment,
    token: input.token,
    topic: `${input.bundleId}.push-type.liveactivity`,
    pushType: "liveactivity",
    priority: input.event === "update" && !input.alert ? "5" : "10",
    payload: fitLiveActivityPayload({
      event: input.event,
      state: input.state,
      alert: input.alert,
      nowEpochSeconds: input.nowEpochSeconds,
    }),
    nowEpochSeconds: input.nowEpochSeconds,
  });
}

export async function sendApnsAlert(input: {
  readonly config: ApnsConfig;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly token: string;
  readonly notification: ApnsNotificationPayload;
  readonly nowEpochSeconds: number;
}): Promise<ApnsSendResult> {
  const threadId =
    input.notification.threadId.length > 0
      ? `${input.notification.environmentId}/${input.notification.threadId}`
      : "t3-agent-alerts";
  return sendApns({
    config: input.config,
    environment: input.environment,
    token: input.token,
    topic: input.bundleId,
    pushType: "alert",
    priority: "10",
    payload: {
      aps: {
        alert: {
          title: input.notification.title,
          body: input.notification.body,
        },
        sound: "default",
        "thread-id": threadId,
      },
      // Expo iOS exposes userInfo.body as notification.content.data for remote pushes.
      body: {
        environmentId: input.notification.environmentId,
        threadId: input.notification.threadId,
        deepLink: input.notification.deepLink,
      },
    },
    nowEpochSeconds: input.nowEpochSeconds,
  });
}

export async function sendApnsDismiss(input: {
  readonly config: ApnsConfig;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly token: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly nowEpochSeconds: number;
}): Promise<ApnsSendResult> {
  const threadIdentifier =
    input.threadId.length > 0 ? `${input.environmentId}/${input.threadId}` : "t3-agent-alerts";
  return sendApns({
    config: input.config,
    environment: input.environment,
    token: input.token,
    topic: input.bundleId,
    pushType: "background",
    priority: "5",
    payload: {
      aps: {
        "content-available": 1,
      },
      t3_action: "dismiss_notifications",
      environmentId: input.environmentId,
      threadId: input.threadId,
      threadIdentifier,
    },
    nowEpochSeconds: input.nowEpochSeconds,
  });
}

export interface FcmServiceAccount {
  readonly project_id: string;
  readonly client_email: string;
  readonly private_key: string;
}

let cachedFcmToken: {
  readonly clientEmail: string;
  readonly token: string;
  readonly expiresAt: number;
} | null = null;

async function getFcmAccessToken(account: FcmServiceAccount, nowSeconds: number): Promise<string> {
  if (
    cachedFcmToken &&
    cachedFcmToken.clientEmail === account.client_email &&
    nowSeconds < cachedFcmToken.expiresAt
  ) {
    return cachedFcmToken.token;
  }
  const encoder = new TextEncoder();
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = base64Url(
    encoder.encode(
      JSON.stringify({
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: nowSeconds,
        exp: nowSeconds + 3600,
      }),
    ),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${claims}`),
  );
  const assertion = `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`FCM OAuth token exchange failed (${response.status})`);
  }
  const parsed = (await response.json()) as { access_token?: string };
  if (!parsed.access_token) throw new Error("FCM OAuth response missing access_token");
  cachedFcmToken = {
    clientEmail: account.client_email,
    token: parsed.access_token,
    expiresAt: nowSeconds + 50 * 60,
  };
  return parsed.access_token;
}

export async function sendFcmData(input: {
  readonly account: FcmServiceAccount;
  readonly token: string;
  readonly packageName: string | null;
  readonly data: Readonly<Record<string, string>>;
  readonly alert: boolean;
  readonly noCollapse?: boolean;
  readonly nowEpochSeconds: number;
}): Promise<{ readonly ok: boolean; readonly unregistered: boolean; readonly status: number }> {
  const accessToken = await getFcmAccessToken(input.account, input.nowEpochSeconds);
  const response = await fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(input.account.project_id)}/messages:send`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token: input.token,
          data: input.data,
          android: {
            priority: "HIGH",
            ttl: "300s",
            ...(!input.alert && !input.noCollapse ? { collapse_key: "t3-agent-activity" } : {}),
            ...(input.packageName ? { restricted_package_name: input.packageName } : {}),
          },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.ok) return { ok: true, unregistered: false, status: response.status };
  if (response.status === 401) cachedFcmToken = null;
  const body = (await response.json().catch(() => null)) as {
    error?: { details?: ReadonlyArray<{ "@type"?: string; errorCode?: string }> };
  } | null;
  const unregistered =
    body?.error?.details?.some(
      (detail) =>
        detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
        detail.errorCode === "UNREGISTERED",
    ) === true;
  return { ok: false, unregistered, status: response.status };
}
