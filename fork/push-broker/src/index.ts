/* oxlint-disable effecttsgo/global-date -- standalone Cloudflare Worker without Effect runtime */
import { DurableObject } from "cloudflare:workers";

import {
  FRESHLY_ARMED_GRACE_MS,
  agentActivityExpiresAt,
  alertForActivityRows,
  androidActivityData,
  androidAlertForAggregate,
  androidAlertForState,
  attentionTransitionRows,
  fitFcmData,
  isAlertablePhase,
  isExpiredAgentActivityState,
  isTerminalPhase,
  makeAggregateState,
  notificationForActivity,
  shouldAlertForActivity,
  shouldUpdateLiveActivity,
  statusForPhase,
  terminalTransitionRows,
  type AgentActivityAggregateState,
  type AgentActivityState,
  type AgentAwarenessPhase,
  type AgentAwarenessPlatform,
  type AgentAwarenessPreferences,
  type ApnsEnvironment,
} from "./activity.ts";
import {
  sendApnsAlert,
  sendApnsDismiss,
  sendApnsLiveActivity,
  sendFcmData,
  sha256Hex,
  timingSafeEqualHex,
  type ApnsConfig,
  type FcmServiceAccount,
} from "./providers.ts";

export interface Env {
  readonly DEVICE_CHANNELS: DurableObjectNamespace<DevicePushChannel>;
  readonly ALLOWED_BUNDLE_ID?: string;
  readonly REGISTRATION_TOKEN?: string;
  readonly APNS_TEAM_ID?: string;
  readonly APNS_KEY_ID?: string;
  readonly APNS_PRIVATE_KEY?: string;
  readonly FCM_SERVICE_ACCOUNT?: string;
}

interface StoredDevice {
  readonly deviceId: string;
  readonly deviceSecretHash: string;
  readonly platform: AgentAwarenessPlatform;
  readonly bundleId: string;
  readonly apsEnvironment: ApnsEnvironment;
  readonly appVersion: string | null;
  pushToken: string | null;
  activityPushToken: string | null;
  remoteStartedAtMs: number | null;
  lastAggregate: AgentActivityAggregateState | null;
  lastDeliveryAtMs: number | null;
  preferences: AgentAwarenessPreferences;
}

interface StoredHostTokens {
  [environmentId: string]: string;
}

interface StoredActivityRows {
  [rowKey: string]: AgentActivityState;
}

const KEY_DEVICE = "device";
const KEY_HOSTS = "hosts";
const KEY_ROWS = "rows";

const MAX_BODY_BYTES = 32 * 1024;
const MAX_ID_LENGTH = 256;
const MAX_PUSH_TOKEN_LENGTH = 4096;
const MAX_HOSTS = 32;
const MAX_ROWS = 64;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1_000;
const APNS_TOKEN_PATTERN = /^[0-9a-fA-F]{64,200}$/;
const VALID_PHASES: ReadonlySet<string> = new Set<AgentAwarenessPhase>([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "stale",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 && decoded.length <= MAX_ID_LENGTH ? decoded : null;
  } catch {
    return null;
  }
}

async function readJsonBody(request: Request): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: 400 | 413 }> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413 };
  }
  const text = await request.text().catch(() => null);
  if (text === null) return { ok: false, status: 400 };
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413 };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400 };
  }
}

function parsePreferences(raw: unknown): AgentAwarenessPreferences | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.liveActivitiesEnabled !== "boolean" ||
    typeof raw.notificationsEnabled !== "boolean" ||
    typeof raw.notifyOnApproval !== "boolean" ||
    typeof raw.notifyOnInput !== "boolean" ||
    typeof raw.notifyOnCompletion !== "boolean" ||
    typeof raw.notifyOnFailure !== "boolean"
  ) {
    return null;
  }
  return {
    liveActivitiesEnabled: raw.liveActivitiesEnabled,
    notificationsEnabled: raw.notificationsEnabled,
    notifyOnApproval: raw.notifyOnApproval,
    notifyOnInput: raw.notifyOnInput,
    notifyOnCompletion: raw.notifyOnCompletion,
    notifyOnFailure: raw.notifyOnFailure,
  };
}

function parseActivityState(
  raw: unknown,
  expected: { readonly environmentId: string; readonly threadId: string },
  nowMs: number,
): AgentActivityState | null {
  if (!isPlainObject(raw)) return null;
  if (
    (raw.environmentId !== undefined && raw.environmentId !== expected.environmentId) ||
    (raw.threadId !== undefined && raw.threadId !== expected.threadId)
  ) {
    return null;
  }
  if (
    typeof raw.phase !== "string" ||
    !VALID_PHASES.has(raw.phase) ||
    typeof raw.projectTitle !== "string" ||
    typeof raw.threadTitle !== "string" ||
    typeof raw.headline !== "string" ||
    typeof raw.modelTitle !== "string" ||
    typeof raw.updatedAt !== "string" ||
    typeof raw.deepLink !== "string" ||
    (raw.detail !== undefined && typeof raw.detail !== "string")
  ) {
    return null;
  }
  const parsedUpdatedAtMs = Date.parse(raw.updatedAt);
  if (!Number.isFinite(parsedUpdatedAtMs)) return null;
  const clampedUpdatedAt =
    parsedUpdatedAtMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS
      ? new Date(nowMs).toISOString()
      : raw.updatedAt;
  return {
    environmentId: expected.environmentId,
    threadId: expected.threadId,
    projectTitle: raw.projectTitle,
    threadTitle: raw.threadTitle,
    phase: raw.phase as AgentAwarenessPhase,
    headline: raw.headline,
    ...(raw.detail !== undefined ? { detail: raw.detail } : {}),
    modelTitle: raw.modelTitle,
    updatedAt: clampedUpdatedAt,
    deepLink: raw.deepLink,
  };
}

function isStoredActivityState(raw: unknown): raw is AgentActivityState {
  return (
    isPlainObject(raw) &&
    typeof raw.environmentId === "string" &&
    typeof raw.threadId === "string" &&
    typeof raw.phase === "string" &&
    VALID_PHASES.has(raw.phase) &&
    typeof raw.projectTitle === "string" &&
    typeof raw.threadTitle === "string" &&
    typeof raw.headline === "string" &&
    typeof raw.modelTitle === "string" &&
    typeof raw.updatedAt === "string" &&
    typeof raw.deepLink === "string" &&
    (raw.detail === undefined || typeof raw.detail === "string")
  );
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function readApnsConfig(env: Env): ApnsConfig | null {
  if (!env.APNS_TEAM_ID || !env.APNS_KEY_ID || !env.APNS_PRIVATE_KEY) return null;
  return {
    teamId: env.APNS_TEAM_ID.trim(),
    keyId: env.APNS_KEY_ID.trim(),
    privateKey: env.APNS_PRIVATE_KEY,
  };
}

function readFcmAccount(env: Env): FcmServiceAccount | null {
  if (!env.FCM_SERVICE_ACCOUNT) return null;
  try {
    const parsed = JSON.parse(env.FCM_SERVICE_ACCOUNT) as Partial<FcmServiceAccount>;
    if (parsed.project_id && parsed.client_email && parsed.private_key) {
      return {
        project_id: parsed.project_id,
        client_email: parsed.client_email,
        private_key: parsed.private_key,
      };
    }
  } catch {}
  return null;
}

export class DevicePushChannel extends DurableObject<Env> {
  private async loadDevice(): Promise<StoredDevice | null> {
    return (await this.ctx.storage.get<StoredDevice>(KEY_DEVICE)) ?? null;
  }

  private async loadHosts(): Promise<StoredHostTokens> {
    return (await this.ctx.storage.get<StoredHostTokens>(KEY_HOSTS)) ?? {};
  }

  private async loadRows(nowMs: number): Promise<StoredActivityRows> {
    const rows = (await this.ctx.storage.get<StoredActivityRows>(KEY_ROWS)) ?? {};
    let pruned = false;
    const next: StoredActivityRows = {};
    for (const [key, state] of Object.entries(rows)) {
      if (!isStoredActivityState(state) || isExpiredAgentActivityState(state, nowMs)) {
        pruned = true;
      } else {
        next[key] = state;
      }
    }
    if (pruned) {
      await this.ctx.storage.put(KEY_ROWS, next);
    }
    return next;
  }

  private async verifyDeviceSecret(
    device: StoredDevice | null,
    secret: string | null,
  ): Promise<boolean> {
    if (!device || !secret) return false;
    const hash = await sha256Hex(secret);
    return timingSafeEqualHex(hash, device.deviceSecretHash);
  }

  private async scheduleNextAlarm(rows: StoredActivityRows, device: StoredDevice): Promise<void> {
    const expiries = Object.values(rows)
      .map((row) => agentActivityExpiresAt(row))
      .filter((ts) => Number.isFinite(ts));
    if (expiries.length === 0) {
      if (device.activityPushToken && device.remoteStartedAtMs !== null) {
        await this.ctx.storage.setAlarm(device.remoteStartedAtMs + FRESHLY_ARMED_GRACE_MS + 1_000);
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    const earliest = Math.min(...expiries);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 5_000, earliest + 1_000));
  }

  private async deliverToDevice(input: {
    readonly device: StoredDevice;
    readonly rows: StoredActivityRows;
    readonly publishedState: AgentActivityState | null;
    readonly dismissedThread?: { readonly environmentId: string; readonly threadId: string } | null;
    readonly replay: boolean;
    readonly nowMs: number;
  }): Promise<void> {
    const { device, rows, publishedState, dismissedThread = null, replay, nowMs } = input;
    const nowEpochSeconds = Math.floor(nowMs / 1_000);
    const activeStates = Object.values(rows);
    const terminalState = publishedState && isTerminalPhase(publishedState) ? publishedState : null;
    const aggregate = makeAggregateState({ activeStates, terminalState, nowMs });

    if (device.platform === "android") {
      await this.deliverAndroid({
        device,
        aggregate,
        publishedState,
        dismissedThread,
        replay,
        nowMs,
        nowEpochSeconds,
      });
      return;
    }

    await this.deliverIos({
      device,
      aggregate,
      publishedState,
      dismissedThread,
      replay,
      nowMs,
      nowEpochSeconds,
    });
  }

  private async deliverIos(input: {
    readonly device: StoredDevice;
    readonly aggregate: AgentActivityAggregateState | null;
    readonly publishedState: AgentActivityState | null;
    readonly dismissedThread: { readonly environmentId: string; readonly threadId: string } | null;
    readonly replay: boolean;
    readonly nowMs: number;
    readonly nowEpochSeconds: number;
  }): Promise<void> {
    const apnsConfig = readApnsConfig(this.env);
    if (!apnsConfig) return;
    const { device, aggregate, publishedState, dismissedThread, replay, nowMs, nowEpochSeconds } =
      input;
    const { preferences } = device;

    const sendDismissIfNeeded = async () => {
      if (replay || !dismissedThread || !preferences.notificationsEnabled || !device.pushToken) {
        return;
      }
      const result = await sendApnsDismiss({
        config: apnsConfig,
        environment: device.apsEnvironment,
        bundleId: device.bundleId,
        token: device.pushToken,
        environmentId: dismissedThread.environmentId,
        threadId: dismissedThread.threadId,
        nowEpochSeconds,
      });
      if (result.permanentTokenFailure) {
        device.pushToken = null;
        await this.ctx.storage.put(KEY_DEVICE, device);
      }
    };

    const deliverLiveActivity = async (): Promise<boolean> => {
      if (!device.activityPushToken) return false;
      if (!preferences.liveActivitiesEnabled) {
        const result = await sendApnsLiveActivity({
          config: apnsConfig,
          environment: device.apsEnvironment,
          bundleId: device.bundleId,
          token: device.activityPushToken,
          event: "end",
          state: null,
          nowEpochSeconds,
        });
        if (result.ok || result.permanentTokenFailure) {
          device.activityPushToken = null;
          device.remoteStartedAtMs = null;
          device.lastAggregate = null;
          device.lastDeliveryAtMs = nowMs;
          await this.ctx.storage.put(KEY_DEVICE, device);
        }
        return true;
      }

      if (aggregate === null) {
        if (
          device.remoteStartedAtMs !== null &&
          nowMs - device.remoteStartedAtMs < FRESHLY_ARMED_GRACE_MS
        ) {
          return true;
        }
        const result = await sendApnsLiveActivity({
          config: apnsConfig,
          environment: device.apsEnvironment,
          bundleId: device.bundleId,
          token: device.activityPushToken,
          event: "end",
          state: null,
          nowEpochSeconds,
        });
        if (result.ok || result.permanentTokenFailure) {
          device.activityPushToken = null;
          device.remoteStartedAtMs = null;
          device.lastAggregate = null;
          device.lastDeliveryAtMs = nowMs;
          await this.ctx.storage.put(KEY_DEVICE, device);
        }
        return true;
      }

      if (
        !shouldUpdateLiveActivity({
          previousAggregate: device.lastAggregate,
          nextAggregate: aggregate,
          lastDeliveryAtMs: device.lastDeliveryAtMs,
          nowMs,
        })
      ) {
        return true;
      }

      const alert = replay
        ? null
        : (alertForActivityRows(
            attentionTransitionRows({
              previousAggregate: device.lastAggregate,
              nextAggregate: aggregate,
              preferences,
            }),
          ) ??
          alertForActivityRows(
            terminalTransitionRows({
              previousAggregate: device.lastAggregate,
              nextAggregate: aggregate,
              preferences,
              nowMs,
            }),
          ));

      const result = await sendApnsLiveActivity({
        config: apnsConfig,
        environment: device.apsEnvironment,
        bundleId: device.bundleId,
        token: device.activityPushToken,
        event: "update",
        state: aggregate,
        alert: preferences.notificationsEnabled ? alert : null,
        nowEpochSeconds,
      });
      if (result.ok) {
        device.lastAggregate = aggregate;
        device.lastDeliveryAtMs = nowMs;
        await this.ctx.storage.put(KEY_DEVICE, device);
        return true;
      }
      if (result.permanentTokenFailure) {
        device.activityPushToken = null;
        device.remoteStartedAtMs = null;
        await this.ctx.storage.put(KEY_DEVICE, device);
        return false;
      }
      return true;
    };

    const handledByLiveActivity = await deliverLiveActivity();
    if (!handledByLiveActivity) {
      if (
        !replay &&
        device.pushToken &&
        publishedState &&
        !isExpiredAgentActivityState(publishedState, nowMs) &&
        shouldAlertForActivity({ ...publishedState, preferences, nowMs })
      ) {
        const notification = notificationForActivity({
          ...publishedState,
          status: statusForPhase(publishedState.phase),
        });
        const result = await sendApnsAlert({
          config: apnsConfig,
          environment: device.apsEnvironment,
          bundleId: device.bundleId,
          token: device.pushToken,
          notification,
          nowEpochSeconds,
        });
        if (result.permanentTokenFailure) {
          device.pushToken = null;
          await this.ctx.storage.put(KEY_DEVICE, device);
        }
        return;
      }
    }

    await sendDismissIfNeeded();
  }

  private async deliverAndroid(input: {
    readonly device: StoredDevice;
    readonly aggregate: AgentActivityAggregateState | null;
    readonly publishedState: AgentActivityState | null;
    readonly dismissedThread: { readonly environmentId: string; readonly threadId: string } | null;
    readonly replay: boolean;
    readonly nowMs: number;
    readonly nowEpochSeconds: number;
  }): Promise<void> {
    const account = readFcmAccount(this.env);
    const { device, aggregate, publishedState, dismissedThread, replay, nowMs, nowEpochSeconds } =
      input;
    if (!account || !device.pushToken) return;
    const { preferences } = device;
    if (
      !preferences.notificationsEnabled &&
      !preferences.liveActivitiesEnabled &&
      publishedState !== null &&
      !replay &&
      !device.lastAggregate
    ) {
      return;
    }

    const previousAggregate = device.lastAggregate
      ? device.lastAggregate
      : device.lastDeliveryAtMs && aggregate
        ? { activities: [] }
        : null;

    let alert: ReturnType<typeof androidAlertForState | typeof androidAlertForAggregate> = null;
    if (!replay && preferences.notificationsEnabled) {
      if (preferences.liveActivitiesEnabled && aggregate && previousAggregate) {
        alert = androidAlertForAggregate({
          previousAggregate,
          nextAggregate: aggregate,
          preferences,
          nowMs,
        });
      } else if (publishedState) {
        alert = androidAlertForState(publishedState, preferences, nowMs);
      }
    }

    let dismissAlertGroup: string | null = null;
    if (!replay && dismissedThread && preferences.notificationsEnabled) {
      const group = JSON.stringify([dismissedThread.environmentId, dismissedThread.threadId]);
      if (alert === null || alert.alert_group !== group) {
        dismissAlertGroup = group;
      }
    }

    const activityData = preferences.liveActivitiesEnabled
      ? androidActivityData(aggregate)
      : { active: "false", activity_expires_at: "0" };

    const userHash = await sha256Hex(`${device.deviceId}:${device.deviceId}`);
    const rawData: Record<string, string> = {
      t3_kind: "agent_activity",
      device_id: device.deviceId,
      user_hash: userHash,
      updated_at: String(nowMs),
      ...activityData,
      ...(dismissAlertGroup ? { dismiss_alert_group: dismissAlertGroup } : {}),
    };
    if (alert) {
      for (const [key, value] of Object.entries(alert)) {
        if (typeof value === "string") rawData[key] = value;
      }
    }
    const data = fitFcmData(rawData);

    const result = await sendFcmData({
      account,
      token: device.pushToken,
      packageName: device.bundleId || null,
      data,
      alert: alert !== null,
      ...(dismissAlertGroup !== null ? { noCollapse: true } : {}),
      nowEpochSeconds,
    });

    if (result.unregistered) {
      device.pushToken = null;
      await this.ctx.storage.put(KEY_DEVICE, device);
      return;
    }
    if (result.ok) {
      if (publishedState !== null || replay || aggregate === null) {
        device.lastAggregate = preferences.liveActivitiesEnabled ? aggregate : null;
        device.lastDeliveryAtMs = nowMs;
        await this.ctx.storage.put(KEY_DEVICE, device);
      }
    }
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const device = await this.loadDevice();
    if (!device) return;
    const rows = await this.loadRows(nowMs);
    await this.deliverToDevice({
      device,
      rows,
      publishedState: null,
      replay: true,
      nowMs,
    });
    await this.scheduleNextAlarm(rows, device);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const nowMs = Date.now();
    const token = bearerToken(request);

    // PUT /v1/devices/:deviceId
    if (
      request.method === "PUT" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments.length === 3
    ) {
      if (!token) return json({ error: "missing_bearer" }, 401);
      const deviceId = decodeSegment(segments[2]!);
      if (!deviceId) return json({ error: "invalid_device_id" }, 400);
      const existing = await this.loadDevice();
      if (existing && !(await this.verifyDeviceSecret(existing, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      if (!existing && this.env.REGISTRATION_TOKEN?.trim()) {
        const provided = request.headers.get("x-registration-token")?.trim() ?? "";
        const [actualHash, expectedHash] = await Promise.all([
          sha256Hex(provided),
          sha256Hex(this.env.REGISTRATION_TOKEN.trim()),
        ]);
        if (!provided || !timingSafeEqualHex(actualHash, expectedHash)) {
          return json({ error: "unauthorized" }, 401);
        }
      }
      const parsedBody = await readJsonBody(request);
      if (!parsedBody.ok) return json({ error: "invalid_payload" }, parsedBody.status);
      if (!isPlainObject(parsedBody.value)) return json({ error: "invalid_payload" }, 400);
      const body = parsedBody.value;
      const platform = body.platform;
      const preferences = parsePreferences(body.preferences);
      if ((platform !== "ios" && platform !== "android") || !preferences) {
        return json({ error: "invalid_payload" }, 400);
      }
      const allowedBundleId = this.env.ALLOWED_BUNDLE_ID?.trim();
      const rawBundleId = typeof body.bundleId === "string" ? body.bundleId.trim() : "";
      const bundleId = rawBundleId || allowedBundleId || "";
      if (allowedBundleId && bundleId !== allowedBundleId) {
        return json({ error: "bundle_id_not_allowed" }, 403);
      }
      const rawPushToken =
        body.pushToken === undefined || body.pushToken === null
          ? undefined
          : typeof body.pushToken === "string"
            ? body.pushToken.trim()
            : null;
      if (rawPushToken === null) return json({ error: "invalid_payload" }, 400);
      if (rawPushToken !== undefined && rawPushToken.length > 0) {
        if (
          rawPushToken.length > MAX_PUSH_TOKEN_LENGTH ||
          (platform === "ios" && !APNS_TOKEN_PATTERN.test(rawPushToken))
        ) {
          return json({ error: "invalid_push_token" }, 400);
        }
      }
      const appVersion =
        typeof body.appVersion === "string"
          ? body.appVersion.trim().slice(0, 64)
          : (existing?.appVersion ?? null);
      const deviceSecretHash = existing ? existing.deviceSecretHash : await sha256Hex(token);
      const device: StoredDevice = {
        deviceId,
        deviceSecretHash,
        platform,
        bundleId,
        apsEnvironment: body.apsEnvironment === "sandbox" ? "sandbox" : "production",
        appVersion,
        pushToken:
          rawPushToken !== undefined
            ? rawPushToken || null
            : (existing?.pushToken ?? null),
        activityPushToken: existing?.activityPushToken ?? null,
        remoteStartedAtMs: existing?.remoteStartedAtMs ?? null,
        lastAggregate: existing?.lastAggregate ?? null,
        lastDeliveryAtMs: existing?.lastDeliveryAtMs ?? null,
        preferences,
      };
      await this.ctx.storage.put(KEY_DEVICE, device);
      const rows = await this.loadRows(nowMs);
      if (
        (device.platform === "ios" &&
          !device.preferences.liveActivitiesEnabled &&
          device.activityPushToken) ||
        (device.platform === "android" && device.pushToken)
      ) {
        await this.deliverToDevice({
          device,
          rows,
          publishedState: null,
          replay: true,
          nowMs,
        });
      }
      return json({ ok: true });
    }

    // DELETE /v1/devices/:deviceId
    if (
      request.method === "DELETE" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments.length === 3
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ ok: true });
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      if (device.platform === "ios" && device.activityPushToken) {
        const apnsConfig = readApnsConfig(this.env);
        if (apnsConfig) {
          await sendApnsLiveActivity({
            config: apnsConfig,
            environment: device.apsEnvironment,
            bundleId: device.bundleId,
            token: device.activityPushToken,
            event: "end",
            state: null,
            nowEpochSeconds: Math.floor(nowMs / 1_000),
          }).catch(() => undefined);
        }
      }
      await this.ctx.storage.deleteAll();
      return json({ ok: true });
    }

    // PUT /v1/devices/:deviceId/live-activity
    if (
      request.method === "PUT" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments[3] === "live-activity" &&
      segments.length === 4
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ error: "device_not_registered" }, 404);
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const parsedBody = await readJsonBody(request);
      if (!parsedBody.ok) return json({ error: "invalid_payload" }, parsedBody.status);
      const activityPushToken =
        isPlainObject(parsedBody.value) && typeof parsedBody.value.activityPushToken === "string"
          ? parsedBody.value.activityPushToken.trim()
          : "";
      if (!activityPushToken || !APNS_TOKEN_PATTERN.test(activityPushToken)) {
        return json({ error: "invalid_payload" }, 400);
      }
      device.activityPushToken = activityPushToken;
      device.remoteStartedAtMs = nowMs;
      // Clear lastAggregate so the replay paints the fresh card immediately.
      device.lastAggregate = null;
      await this.ctx.storage.put(KEY_DEVICE, device);
      const rows = await this.loadRows(nowMs);
      await this.deliverToDevice({
        device,
        rows,
        publishedState: null,
        replay: true,
        nowMs,
      });
      await this.scheduleNextAlarm(rows, device);
      return json({ ok: true });
    }

    // GET /v1/devices/:deviceId/snapshot
    if (
      request.method === "GET" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments[3] === "snapshot" &&
      segments.length === 4
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ aggregate: null });
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const rows = await this.loadRows(nowMs);
      const aggregate = makeAggregateState({
        activeStates: Object.values(rows),
        terminalState: null,
        nowMs,
      });
      return json({ aggregate });
    }

    // POST /v1/devices/:deviceId/hosts
    if (
      request.method === "POST" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments[3] === "hosts" &&
      segments.length === 4
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ error: "device_not_registered" }, 404);
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const parsedBody = await readJsonBody(request);
      if (!parsedBody.ok) return json({ error: "invalid_payload" }, parsedBody.status);
      const environmentId =
        isPlainObject(parsedBody.value) && typeof parsedBody.value.environmentId === "string"
          ? parsedBody.value.environmentId.trim()
          : "";
      if (!environmentId || environmentId.length > MAX_ID_LENGTH) {
        return json({ error: "invalid_payload" }, 400);
      }
      const hosts = await this.loadHosts();
      const existingToken = hosts[environmentId];
      if (existingToken) {
        return json({ publishToken: existingToken });
      }
      if (Object.keys(hosts).length >= MAX_HOSTS) {
        return json({ error: "too_many_hosts" }, 429);
      }
      const publishToken = randomToken();
      hosts[environmentId] = publishToken;
      await this.ctx.storage.put(KEY_HOSTS, hosts);
      return json({ publishToken });
    }

    // DELETE /v1/devices/:deviceId/hosts/:environmentId
    if (
      request.method === "DELETE" &&
      segments[0] === "v1" &&
      segments[1] === "devices" &&
      segments[3] === "hosts" &&
      segments.length === 5
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ ok: true });
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const environmentId = decodeSegment(segments[4]!);
      if (!environmentId) return json({ error: "invalid_environment_id" }, 400);
      const hosts = await this.loadHosts();
      delete hosts[environmentId];
      await this.ctx.storage.put(KEY_HOSTS, hosts);
      const rows = await this.loadRows(nowMs);
      let changed = false;
      for (const [key, row] of Object.entries(rows)) {
        if (row.environmentId === environmentId || key.startsWith(`${environmentId}:`)) {
          delete rows[key];
          changed = true;
        }
      }
      if (changed) {
        await this.ctx.storage.put(KEY_ROWS, rows);
        await this.deliverToDevice({
          device,
          rows,
          publishedState: null,
          replay: true,
          nowMs,
        });
        await this.scheduleNextAlarm(rows, device);
      }
      return json({ ok: true });
    }

    // POST /v1/publish/:deviceId/:environmentId/:threadId
    if (
      request.method === "POST" &&
      segments[0] === "v1" &&
      segments[1] === "publish" &&
      segments.length === 5
    ) {
      if (!token) return json({ error: "missing_bearer" }, 401);
      const device = await this.loadDevice();
      if (!device) return json({ error: "device_not_registered" }, 404);
      const environmentId = decodeSegment(segments[3]!);
      const threadId = decodeSegment(segments[4]!);
      if (!environmentId || !threadId) return json({ error: "invalid_path" }, 400);
      const hosts = await this.loadHosts();
      const expectedToken = hosts[environmentId];
      if (!expectedToken) return json({ error: "unauthorized" }, 401);
      const [actualHash, expectedHash] = await Promise.all([
        sha256Hex(token),
        sha256Hex(expectedToken),
      ]);
      if (!timingSafeEqualHex(actualHash, expectedHash)) {
        return json({ error: "unauthorized" }, 401);
      }
      const parsedBody = await readJsonBody(request);
      if (!parsedBody.ok) return json({ error: "invalid_payload" }, parsedBody.status);
      if (!isPlainObject(parsedBody.value) || !("state" in parsedBody.value)) {
        return json({ error: "invalid_payload" }, 400);
      }

      const rawState = parsedBody.value.state;
      let state: AgentActivityState | null;
      if (rawState === null || rawState === undefined) {
        state = null;
      } else {
        state = parseActivityState(rawState, { environmentId, threadId }, nowMs);
        if (!state) return json({ error: "invalid_state" }, 400);
      }

      const rows = await this.loadRows(nowMs);
      const rowKey = `${environmentId}:${threadId}`;
      const previousState = rows[rowKey] ?? null;
      const dismissedThread =
        (previousState !== null &&
          isAlertablePhase(previousState.phase) &&
          (state === null ||
            state.phase !== previousState.phase ||
            state.updatedAt !== previousState.updatedAt)) ||
        (previousState === null && state === null)
          ? { environmentId, threadId }
          : null;
      if (state === null) {
        delete rows[rowKey];
      } else {
        if (!(rowKey in rows)) {
          const keys = Object.keys(rows);
          if (keys.length >= MAX_ROWS) {
            keys.sort((a, b) => rows[a]!.updatedAt.localeCompare(rows[b]!.updatedAt));
            for (const oldest of keys.slice(0, keys.length - MAX_ROWS + 1)) {
              delete rows[oldest];
            }
          }
        }
        rows[rowKey] = state;
      }
      await this.ctx.storage.put(KEY_ROWS, rows);
      await this.deliverToDevice({
        device,
        rows,
        publishedState: state,
        dismissedThread,
        replay: false,
        nowMs,
      });
      await this.scheduleNextAlarm(rows, device);
      return json({ ok: true });
    }

    return json({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }
    const segments = url.pathname.split("/").filter(Boolean);
    const deviceId =
      segments[0] === "v1" &&
      (segments[1] === "devices" || segments[1] === "publish") &&
      segments[2]
        ? decodeSegment(segments[2])
        : null;
    if (!deviceId) {
      return json({ error: "not_found" }, 404);
    }
    const stub = env.DEVICE_CHANNELS.get(env.DEVICE_CHANNELS.idFromName(deviceId));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
