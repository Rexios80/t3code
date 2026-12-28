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
      if (isExpiredAgentActivityState(state, nowMs)) {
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
      const deviceId = decodeURIComponent(segments[2]!);
      const existing = await this.loadDevice();
      if (existing && !(await this.verifyDeviceSecret(existing, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const body = (await request.json().catch(() => null)) as {
        readonly platform?: AgentAwarenessPlatform;
        readonly bundleId?: string;
        readonly apsEnvironment?: ApnsEnvironment;
        readonly appVersion?: string;
        readonly pushToken?: string;
        readonly preferences?: AgentAwarenessPreferences;
      } | null;
      if (!body || (body.platform !== "ios" && body.platform !== "android") || !body.preferences) {
        return json({ error: "invalid_payload" }, 400);
      }
      const allowedBundleId = this.env.ALLOWED_BUNDLE_ID?.trim();
      const bundleId = body.bundleId?.trim() || allowedBundleId || "";
      if (allowedBundleId && bundleId !== allowedBundleId) {
        return json({ error: "bundle_id_not_allowed" }, 403);
      }
      const deviceSecretHash = existing ? existing.deviceSecretHash : await sha256Hex(token);
      const device: StoredDevice = {
        deviceId,
        deviceSecretHash,
        platform: body.platform,
        bundleId,
        apsEnvironment: body.apsEnvironment === "sandbox" ? "sandbox" : "production",
        appVersion: body.appVersion?.trim() ?? existing?.appVersion ?? null,
        pushToken: body.pushToken?.trim() ?? existing?.pushToken ?? null,
        activityPushToken: existing?.activityPushToken ?? null,
        remoteStartedAtMs: existing?.remoteStartedAtMs ?? null,
        lastAggregate: existing?.lastAggregate ?? null,
        lastDeliveryAtMs: existing?.lastDeliveryAtMs ?? null,
        preferences: body.preferences,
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
      segments[3] === "live-activity"
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ error: "device_not_registered" }, 404);
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const body = (await request.json().catch(() => null)) as {
        readonly activityPushToken?: string;
      } | null;
      const activityPushToken = body?.activityPushToken?.trim();
      if (!activityPushToken) return json({ error: "invalid_payload" }, 400);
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
      segments[3] === "snapshot"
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
      segments[3] === "hosts"
    ) {
      const device = await this.loadDevice();
      if (!device) return json({ error: "device_not_registered" }, 404);
      if (!(await this.verifyDeviceSecret(device, token))) {
        return json({ error: "unauthorized" }, 401);
      }
      const body = (await request.json().catch(() => null)) as {
        readonly environmentId?: string;
      } | null;
      const environmentId = body?.environmentId?.trim();
      if (!environmentId) return json({ error: "invalid_payload" }, 400);
      const hosts = await this.loadHosts();
      const existingToken = hosts[environmentId];
      if (existingToken) {
        return json({ publishToken: existingToken });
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
      const environmentId = decodeURIComponent(segments[4]!);
      const hosts = await this.loadHosts();
      delete hosts[environmentId];
      await this.ctx.storage.put(KEY_HOSTS, hosts);
      const rows = await this.loadRows(nowMs);
      let changed = false;
      for (const [key, row] of Object.entries(rows)) {
        if (row.environmentId === environmentId) {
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
      const environmentId = decodeURIComponent(segments[3]!);
      const threadId = decodeURIComponent(segments[4]!);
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
      const body = (await request.json().catch(() => null)) as {
        readonly state?: AgentActivityState | null;
      } | null;
      if (!body || !("state" in body)) return json({ error: "invalid_payload" }, 400);

      const rows = await this.loadRows(nowMs);
      const rowKey = `${environmentId}:${threadId}`;
      const previousState = rows[rowKey] ?? null;
      const state = body.state ?? null;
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
        ? decodeURIComponent(segments[2])
        : null;
    if (!deviceId) {
      return json({ error: "not_found" }, 404);
    }
    const stub = env.DEVICE_CHANNELS.get(env.DEVICE_CHANNELS.idFromName(deviceId));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
