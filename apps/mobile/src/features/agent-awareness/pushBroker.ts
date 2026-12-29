import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  RelayAgentActivitySnapshotResponse,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { request } from "@t3tools/client-runtime/rpc";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as MobileStorage from "../../persistence/mobile-storage";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

const PUSH_BROKER_SECRET_KEY = "r5.push_broker.device_secret";

export class PushBrokerRequestError extends Schema.TaggedError<PushBrokerRequestError>()(
  "PushBrokerRequestError",
  {
    operation: Schema.String,
    status: Schema.NullOr(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Push broker ${this.operation} failed${this.status === null ? "" : ` (${this.status})`}.`;
  }
}

export class PushBrokerDeviceNotRegisteredError extends Schema.TaggedError<PushBrokerDeviceNotRegisteredError>()(
  "PushBrokerDeviceNotRegisteredError",
  {},
) {
  override get message(): string {
    return "Push broker device is not registered.";
  }
}

export const isPushBrokerDeviceNotRegisteredError = Schema.is(PushBrokerDeviceNotRegisteredError);

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

let cachedDeviceSecretPromise: Promise<string> | null = null;

async function loadOrCreateDeviceSecret(): Promise<string> {
  if (!cachedDeviceSecretPromise) {
    cachedDeviceSecretPromise = (async () => {
      const existing = await SecureStore.getItemAsync(PUSH_BROKER_SECRET_KEY);
      if (existing && existing.trim().length > 0) return existing.trim();
      const bytes = await Crypto.getRandomBytesAsync(32);
      const created = base64Url(bytes);
      await SecureStore.setItemAsync(PUSH_BROKER_SECRET_KEY, created);
      return created;
    })().catch((error) => {
      cachedDeviceSecretPromise = null;
      throw error;
    });
  }
  return cachedDeviceSecretPromise;
}

export function readPushBrokerUrl(): string | null {
  const url = resolveCloudPublicConfig().pushBroker.url;
  return url ? url.replace(/\/+$/, "") : null;
}

async function brokerFetch(
  brokerUrl: string,
  path: string,
  init: { readonly method: string; readonly body?: unknown },
): Promise<Response> {
  const secret = await loadOrCreateDeviceSecret();
  return fetch(`${brokerUrl}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${secret}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

export const registerDeviceWithPushBroker = Effect.fn("pushBroker.registerDevice")(function* (
  brokerUrl: string,
  payload: RelayDeviceRegistrationRequest,
): Effect.fn.Return<void, PushBrokerRequestError> {
  const response = yield* Effect.tryPromise({
    try: () =>
      brokerFetch(brokerUrl, `/v1/devices/${encodeURIComponent(payload.deviceId)}`, {
        method: "PUT",
        body: payload,
      }),
    catch: (cause) =>
      new PushBrokerRequestError({ operation: "registerDevice", status: null, cause }),
  });
  if (!response.ok) {
    return yield* new PushBrokerRequestError({
      operation: "registerDevice",
      status: response.status,
    });
  }
});

export const unregisterDeviceWithPushBroker = Effect.fn("pushBroker.unregisterDevice")(function* (
  brokerUrl: string,
  deviceId: string,
): Effect.fn.Return<void, PushBrokerRequestError> {
  const response = yield* Effect.tryPromise({
    try: () =>
      brokerFetch(brokerUrl, `/v1/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      }),
    catch: (cause) =>
      new PushBrokerRequestError({ operation: "unregisterDevice", status: null, cause }),
  });
  if (!response.ok && response.status !== 404) {
    return yield* new PushBrokerRequestError({
      operation: "unregisterDevice",
      status: response.status,
    });
  }
});

export const registerLiveActivityWithPushBroker = Effect.fn("pushBroker.registerLiveActivity")(
  function* (
    brokerUrl: string,
    payload: RelayLiveActivityRegistrationRequest,
  ): Effect.fn.Return<void, PushBrokerRequestError | PushBrokerDeviceNotRegisteredError> {
    const response = yield* Effect.tryPromise({
      try: () =>
        brokerFetch(
          brokerUrl,
          `/v1/devices/${encodeURIComponent(payload.deviceId)}/live-activity`,
          {
            method: "PUT",
            body: { activityPushToken: payload.activityPushToken },
          },
        ),
      catch: (cause) =>
        new PushBrokerRequestError({ operation: "registerLiveActivity", status: null, cause }),
    });
    if (response.status === 404) {
      return yield* new PushBrokerDeviceNotRegisteredError();
    }
    if (!response.ok) {
      return yield* new PushBrokerRequestError({
        operation: "registerLiveActivity",
        status: response.status,
      });
    }
  },
);

export const getAgentActivitySnapshotFromPushBroker = Effect.fn("pushBroker.getSnapshot")(
  function* (
    brokerUrl: string,
    deviceId: string,
  ): Effect.fn.Return<RelayAgentActivitySnapshotResponse, PushBrokerRequestError> {
    const response = yield* Effect.tryPromise({
      try: () =>
        brokerFetch(brokerUrl, `/v1/devices/${encodeURIComponent(deviceId)}/snapshot`, {
          method: "GET",
        }),
      catch: (cause) =>
        new PushBrokerRequestError({ operation: "getSnapshot", status: null, cause }),
    });
    if (!response.ok) {
      return yield* new PushBrokerRequestError({
        operation: "getSnapshot",
        status: response.status,
      });
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<RelayAgentActivitySnapshotResponse>,
      catch: (cause) =>
        new PushBrokerRequestError({ operation: "getSnapshot", status: response.status, cause }),
    });
  },
);

async function mintHostPublishToken(
  brokerUrl: string,
  deviceId: string,
  environmentId: EnvironmentId,
): Promise<string | null> {
  const response = await brokerFetch(
    brokerUrl,
    `/v1/devices/${encodeURIComponent(deviceId)}/hosts`,
    {
      method: "POST",
      body: { environmentId },
    },
  );
  if (!response.ok) return null;
  const parsed = (await response.json().catch(() => null)) as { publishToken?: string } | null;
  return parsed?.publishToken?.trim() || null;
}

async function revokeHostPublishToken(
  brokerUrl: string,
  deviceId: string,
  environmentId: EnvironmentId,
): Promise<void> {
  await brokerFetch(
    brokerUrl,
    `/v1/devices/${encodeURIComponent(deviceId)}/hosts/${encodeURIComponent(environmentId)}`,
    { method: "DELETE" },
  ).catch(() => undefined);
}

export function makePushBrokerSyncLayer(options: {
  readonly ensureDeviceRegistered: () => Promise<void>;
}) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const brokerUrl = readPushBrokerUrl();
      if (!brokerUrl) return;
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const storage = yield* MobileStorage.MobileStorage;
      const layerScope = yield* Effect.scope;
      const syncedGenerationByEnv = new Map<EnvironmentId, number>();
      const watchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
      let deviceIdCache: string | null = null;

      const getDeviceId = Effect.suspend(() =>
        deviceIdCache !== null
          ? Effect.succeed(deviceIdCache)
          : storage.loadOrCreateAgentAwarenessDeviceId.pipe(
              Effect.tap((id) =>
                Effect.sync(() => {
                  deviceIdCache = id;
                }),
              ),
            ),
      );

      const syncEnvironment = Effect.fn("pushBroker.syncEnvironment")(function* (
        environmentId: EnvironmentId,
        generation: number,
      ) {
        if (syncedGenerationByEnv.get(environmentId) === generation) return;
        yield* Effect.tryPromise({
          try: () => options.ensureDeviceRegistered(),
          catch: (cause) =>
            new PushBrokerRequestError({
              operation: "ensureDeviceRegistered",
              status: null,
              cause,
            }),
        }).pipe(Effect.ignore);
        const deviceId = yield* getDeviceId;
        const publishToken = yield* Effect.tryPromise({
          try: () => mintHostPublishToken(brokerUrl, deviceId, environmentId),
          catch: (cause) =>
            new PushBrokerRequestError({ operation: "mintHostPublishToken", status: null, cause }),
        }).pipe(Effect.orElseSucceed(() => null));
        if (!publishToken) return;
        yield* registry
          .run(
            environmentId,
            request(WS_METHODS.serverUpsertPushSubscription, {
              brokerUrl,
              deviceId,
              publishToken,
            }),
          )
          .pipe(Effect.timeout("10 seconds"));
        syncedGenerationByEnv.set(environmentId, generation);
      });

      const forkSyncEnvironment = (environmentId: EnvironmentId, generation: number) =>
        syncEnvironment(environmentId, generation).pipe(
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
          Effect.asVoid,
        );

      const syncWatchers = Effect.fn("pushBroker.syncWatchers")(function* (
        entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>,
      ) {
        const enabledIds = new Set(
          [...entries.entries()]
            .filter(([, entry]) => entry.enabled)
            .map(([environmentId]) => environmentId),
        );
        for (const [environmentId, fiber] of watchers) {
          if (!enabledIds.has(environmentId)) {
            watchers.delete(environmentId);
            syncedGenerationByEnv.delete(environmentId);
            yield* Fiber.interrupt(fiber);
            if (deviceIdCache) {
              const id = deviceIdCache;
              yield* Effect.tryPromise({
                try: () => revokeHostPublishToken(brokerUrl, id, environmentId),
                catch: (cause) =>
                  new PushBrokerRequestError({
                    operation: "revokeHostPublishToken",
                    status: null,
                    cause,
                  }),
              }).pipe(Effect.ignore, Effect.forkIn(layerScope));
            }
          }
        }
        if (typeof registry.stateChanges !== "function") return;
        for (const environmentId of enabledIds) {
          if (watchers.has(environmentId)) continue;
          const fiber = yield* registry.stateChanges(environmentId).pipe(
            Stream.runForEach((state) =>
              state.phase === "connected"
                ? forkSyncEnvironment(environmentId, state.generation)
                : Effect.sync(() => {
                    syncedGenerationByEnv.delete(environmentId);
                  }),
            ),
            Effect.ignoreCause,
            Effect.forkIn(layerScope),
          );
          watchers.set(environmentId, fiber);
          if (typeof registry.state === "function") {
            const current = yield* registry
              .state(environmentId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (current?.phase === "connected") {
              yield* forkSyncEnvironment(environmentId, current.generation);
            }
          }
        }
      });

      // Start push-broker registration on app launch regardless of T3 Connect sign-in.
      yield* Effect.tryPromise({
        try: () => options.ensureDeviceRegistered(),
        catch: (cause) =>
          new PushBrokerRequestError({ operation: "ensureDeviceRegistered", status: null, cause }),
      }).pipe(Effect.ignore, Effect.forkIn(layerScope));
      yield* syncWatchers(yield* SubscriptionRef.get(registry.entries));
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.runForEach((entries) => syncWatchers(entries)),
        Effect.forkScoped,
      );
    }),
  );
}
