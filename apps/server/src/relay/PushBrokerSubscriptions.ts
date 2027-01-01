import * as NodeNet from "node:net";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerRemovePushSubscriptionInput,
  ServerUpsertPushSubscriptionInput,
} from "@t3tools/contracts/rpc";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { normalizeHostname } from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const PUSH_BROKER_SUBSCRIPTIONS_SECRET = "r5_push_broker_subscriptions";
const MAX_PUSH_BROKER_SUBSCRIPTIONS = 32;
const MAX_PUSH_BROKER_SUBSCRIPTIONS_PER_SESSION = 4;
const DEFAULT_PUSH_BROKER_HOST = "r5code-push.workers.dev";
const DEFAULT_PUSH_BROKER_WORKERS_PATTERN = /^r5code-push\.[a-z0-9-]+\.workers\.dev$/i;

const PushBrokerSubscriptionSchema = Schema.Struct({
  brokerUrl: Schema.String,
  deviceId: Schema.String,
  publishToken: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
});
export type PushBrokerSubscription = typeof PushBrokerSubscriptionSchema.Type;

type SessionLister = Pick<EnvironmentAuth.EnvironmentAuth["Service"], "listSessions">;

const PushBrokerSubscriptionsJson = Schema.fromJsonString(
  Schema.Array(PushBrokerSubscriptionSchema),
);
const decodeSubscriptions = Schema.decodeUnknownOption(PushBrokerSubscriptionsJson);
const encodeSubscriptions = Schema.encodeEffect(PushBrokerSubscriptionsJson);

const storeLocks = new WeakMap<
  ServerSecretStore.ServerSecretStore["Service"],
  Semaphore.Semaphore
>();

function withSubscriptionStoreLock<A, E, R>(
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  let lock = storeLocks.get(secrets);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    storeLocks.set(secrets, lock);
  }
  return lock.withPermits(1)(effect);
}

function isBlockedProductionBrokerHost(rawHostname: string, normalizedHost: string): boolean {
  if (
    rawHostname === "" ||
    rawHostname.endsWith(".") ||
    rawHostname.startsWith("[") ||
    NodeNet.isIP(normalizedHost) !== 0
  ) {
    return true;
  }
  return (
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost === "local" ||
    normalizedHost.endsWith(".local") ||
    normalizedHost === "internal" ||
    normalizedHost.endsWith(".internal") ||
    !normalizedHost.includes(".")
  );
}

function parseAllowedHostsFromEnv(): {
  readonly exact: ReadonlySet<string>;
  readonly suffixes: ReadonlyArray<string>;
} {
  const exact = new Set<string>();
  const suffixes: string[] = [];

  const configuredUrl = process.env.T3CODE_MOBILE_PUSH_BROKER_URL?.trim();
  if (configuredUrl) {
    try {
      const parsed = new URL(configuredUrl);
      const rawHostname = parsed.hostname.toLowerCase();
      if (parsed.protocol === "https:" && parsed.username === "" && parsed.password === "") {
        const host = normalizeHostname(rawHostname);
        if (!isBlockedProductionBrokerHost(rawHostname, host)) {
          exact.add(host);
        }
      }
    } catch {
      // Ignore malformed env value.
    }
  }

  const configuredHosts = process.env.T3CODE_PUSH_BROKER_ALLOWED_HOSTS?.trim();
  if (configuredHosts) {
    for (const rawEntry of configuredHosts.split(",")) {
      const entry = rawEntry.trim().toLowerCase().replace(/\.+$/u, "");
      if (!entry) continue;
      const suffix = entry.startsWith("*.") ? entry.slice(1) : entry;
      if (suffix.startsWith(".")) {
        const domain = suffix.slice(1);
        if (domain.includes(".") && !isBlockedProductionBrokerHost(domain, domain)) {
          suffixes.push(suffix);
        }
      } else if (!isBlockedProductionBrokerHost(entry, entry)) {
        exact.add(entry);
      }
    }
  }

  return { exact, suffixes };
}

function isAllowedPushBrokerHost(normalizedHost: string): boolean {
  if (
    normalizedHost === DEFAULT_PUSH_BROKER_HOST ||
    DEFAULT_PUSH_BROKER_WORKERS_PATTERN.test(normalizedHost)
  ) {
    return true;
  }
  const envAllowed = parseAllowedHostsFromEnv();
  if (envAllowed.exact.has(normalizedHost)) {
    return true;
  }
  return envAllowed.suffixes.some(
    (suffix) => normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length,
  );
}

function normalizeBrokerUrl(
  raw: string,
  options: { readonly allowInsecureLocalhost: boolean },
): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    const rawHostname = parsed.hostname.toLowerCase();
    const isLocalDev =
      options.allowInsecureLocalhost &&
      parsed.protocol === "http:" &&
      (rawHostname === "localhost" || rawHostname === "127.0.0.1");
    if (isLocalDev) {
      return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    }
    if (parsed.protocol !== "https:") {
      return null;
    }
    const normalizedHost = normalizeHostname(rawHostname);
    if (isBlockedProductionBrokerHost(rawHostname, normalizedHost)) {
      return null;
    }
    if (!isAllowedPushBrokerHost(normalizedHost)) {
      return null;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

// Untraced: called inside PushBrokerSubscriptions operations whose spans already cover it.
const readActiveSessionIds = Effect.fnUntraced(function* (
  auth: SessionLister,
): Effect.fn.Return<ReadonlySet<string> | null> {
  const now = (yield* DateTime.now).epochMilliseconds;
  return yield* auth.listSessions().pipe(
    Effect.map((sessions): ReadonlySet<string> => {
      const active = new Set<string>();
      for (const session of sessions) {
        if (session.connected || session.expiresAt.epochMilliseconds > now) {
          active.add(session.sessionId);
        }
      }
      return active;
    }),
    Effect.catch((error) =>
      Effect.logWarning("failed to list active sessions for push broker check", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );
});

export const listPushBrokerSubscriptions = Effect.fn("PushBrokerSubscriptions.list")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
): Effect.fn.Return<ReadonlyArray<PushBrokerSubscription>> {
  return yield* secrets.get(PUSH_BROKER_SUBSCRIPTIONS_SECRET).pipe(
    Effect.map((bytes) =>
      Option.isSome(bytes)
        ? Option.getOrElse(
            decodeSubscriptions(new TextDecoder().decode(bytes.value)),
            (): ReadonlyArray<PushBrokerSubscription> => [],
          )
        : [],
    ),
    Effect.orElseSucceed((): ReadonlyArray<PushBrokerSubscription> => []),
  );
});

const savePushBrokerSubscriptions = Effect.fn("PushBrokerSubscriptions.save")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  subscriptions: ReadonlyArray<PushBrokerSubscription>,
) {
  if (subscriptions.length === 0) {
    yield* secrets.remove(PUSH_BROKER_SUBSCRIPTIONS_SECRET).pipe(Effect.ignore);
    return;
  }
  yield* encodeSubscriptions(subscriptions).pipe(
    Effect.flatMap((json) =>
      secrets.set(PUSH_BROKER_SUBSCRIPTIONS_SECRET, new TextEncoder().encode(json)),
    ),
    Effect.ignore,
  );
});

// Untraced: called inside PushBrokerSubscriptions operations whose spans already cover it.
const filterAndPruneRevokedSubscriptions = Effect.fnUntraced(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  subscriptions: ReadonlyArray<PushBrokerSubscription>,
  auth: SessionLister | undefined,
): Effect.fn.Return<ReadonlyArray<PushBrokerSubscription>> {
  if (auth === undefined || !subscriptions.some((item) => item.sessionId !== undefined)) {
    return subscriptions;
  }
  const activeSessionIds = yield* readActiveSessionIds(auth);
  if (activeSessionIds === null) {
    return subscriptions.filter((item) => item.sessionId === undefined);
  }
  const revokedSessionIds = new Set<string>();
  const eligible: PushBrokerSubscription[] = [];
  for (const item of subscriptions) {
    if (item.sessionId !== undefined && !activeSessionIds.has(item.sessionId)) {
      revokedSessionIds.add(item.sessionId);
    } else {
      eligible.push(item);
    }
  }
  if (revokedSessionIds.size > 0) {
    yield* withSubscriptionStoreLock(
      secrets,
      Effect.gen(function* () {
        const latest = yield* listPushBrokerSubscriptions(secrets);
        const pruned = latest.filter(
          (item) => item.sessionId === undefined || !revokedSessionIds.has(item.sessionId),
        );
        if (pruned.length !== latest.length) {
          yield* savePushBrokerSubscriptions(secrets, pruned);
        }
      }),
    );
  }
  return eligible;
});

export const listActivePushBrokerSubscriptions = Effect.fn("PushBrokerSubscriptions.listActive")(
  function* (
    secrets: ServerSecretStore.ServerSecretStore["Service"],
    options: {
      readonly auth?: SessionLister | undefined;
      readonly allowInsecureLocalhost: boolean;
    },
  ): Effect.fn.Return<ReadonlyArray<PushBrokerSubscription>> {
    const current = yield* listPushBrokerSubscriptions(secrets);
    if (current.length === 0) return [];

    const eligible = yield* filterAndPruneRevokedSubscriptions(secrets, current, options.auth);
    const allowed: PushBrokerSubscription[] = [];
    for (const item of eligible) {
      const normalizedUrl = normalizeBrokerUrl(item.brokerUrl, {
        allowInsecureLocalhost: options.allowInsecureLocalhost,
      });
      if (!normalizedUrl) {
        yield* Effect.logWarning("push broker subscription skipped; disallowed broker URL", {
          deviceId: item.deviceId,
        });
        continue;
      }
      allowed.push(normalizedUrl === item.brokerUrl ? item : { ...item, brokerUrl: normalizedUrl });
    }
    return allowed;
  },
);

export const upsertPushBrokerSubscription = Effect.fn("PushBrokerSubscriptions.upsert")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  input: ServerUpsertPushSubscriptionInput,
  options: {
    readonly sessionId: string;
    readonly allowInsecureLocalhost: boolean;
    readonly auth?: SessionLister | undefined;
  },
): Effect.fn.Return<boolean> {
  const brokerUrl = normalizeBrokerUrl(input.brokerUrl, {
    allowInsecureLocalhost: options.allowInsecureLocalhost,
  });
  if (!brokerUrl) {
    yield* Effect.logWarning("push broker subscription rejected; disallowed broker URL", {
      deviceId: input.deviceId,
    });
    return false;
  }

  return yield* withSubscriptionStoreLock(
    secrets,
    Effect.gen(function* () {
      const current = yield* listPushBrokerSubscriptions(secrets);
      const existing = current.find((item) => item.deviceId === input.deviceId);
      const needsSessionCheck =
        options.auth !== undefined &&
        ((existing !== undefined &&
          existing.sessionId !== undefined &&
          existing.sessionId !== options.sessionId) ||
          current.length >= MAX_PUSH_BROKER_SUBSCRIPTIONS);
      const activeSessionIds =
        needsSessionCheck && options.auth !== undefined
          ? yield* readActiveSessionIds(options.auth)
          : null;

      if (
        existing !== undefined &&
        existing.sessionId !== undefined &&
        existing.sessionId !== options.sessionId
      ) {
        if (activeSessionIds === null || activeSessionIds.has(existing.sessionId)) {
          yield* Effect.logWarning(
            "push broker subscription rejected; device owned by another active session",
            { deviceId: input.deviceId },
          );
          return false;
        }
      }

      const liveEntries =
        activeSessionIds === null
          ? current
          : current.filter(
              (item) => item.sessionId === undefined || activeSessionIds.has(item.sessionId),
            );

      const changed =
        !existing ||
        existing.brokerUrl !== brokerUrl ||
        existing.publishToken !== input.publishToken ||
        existing.sessionId !== options.sessionId;

      const withoutDevice = liveEntries.filter((item) => item.deviceId !== input.deviceId);
      const sameSession = withoutDevice.filter((item) => item.sessionId === options.sessionId);
      const overflowCount = Math.max(
        0,
        sameSession.length - (MAX_PUSH_BROKER_SUBSCRIPTIONS_PER_SESSION - 1),
      );
      const evictedSameSessionIds = new Set(
        sameSession.slice(0, overflowCount).map((item) => item.deviceId),
      );
      const retained = withoutDevice.filter((item) => !evictedSameSessionIds.has(item.deviceId));
      if (retained.length >= MAX_PUSH_BROKER_SUBSCRIPTIONS) {
        yield* Effect.logWarning("push broker subscription limit reached", {
          deviceId: input.deviceId,
          limit: MAX_PUSH_BROKER_SUBSCRIPTIONS,
        });
        return false;
      }

      const next: ReadonlyArray<PushBrokerSubscription> = [
        ...retained,
        {
          brokerUrl,
          deviceId: input.deviceId,
          publishToken: input.publishToken,
          sessionId: options.sessionId,
        },
      ];
      yield* savePushBrokerSubscriptions(secrets, next);
      return changed;
    }),
  );
});

export const removePushBrokerSubscription = Effect.fn("PushBrokerSubscriptions.remove")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  input: ServerRemovePushSubscriptionInput,
  options: { readonly sessionId: string },
) {
  yield* withSubscriptionStoreLock(
    secrets,
    Effect.gen(function* () {
      const current = yield* listPushBrokerSubscriptions(secrets);
      const next = current.filter(
        (item) =>
          item.deviceId !== input.deviceId ||
          (item.sessionId !== undefined && item.sessionId !== options.sessionId),
      );
      if (next.length === current.length) return;
      yield* savePushBrokerSubscriptions(secrets, next);
    }),
  );
});

export const publishToPushBrokerSubscriptions = Effect.fn("PushBrokerSubscriptions.publish")(
  function* (input: {
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly subscriptions: ReadonlyArray<PushBrokerSubscription>;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly state: RelayAgentActivityState | null;
    readonly allowInsecureLocalhost?: boolean | undefined;
    readonly auth?: SessionLister | undefined;
  }) {
    const allowInsecureLocalhost = input.allowInsecureLocalhost ?? false;
    const targets = yield* filterAndPruneRevokedSubscriptions(
      input.secrets,
      input.subscriptions,
      input.auth,
    );

    const httpClient = yield* HttpClient.HttpClient;
    const revokedTokensByDeviceId = new Map<string, string>();

    yield* Effect.forEach(
      targets,
      (subscription) =>
        Effect.gen(function* () {
          const normalizedUrl = normalizeBrokerUrl(subscription.brokerUrl, {
            allowInsecureLocalhost,
          });
          if (!normalizedUrl) {
            yield* Effect.logWarning("push broker publish skipped; disallowed broker URL", {
              deviceId: subscription.deviceId,
            });
            return;
          }
          const url = `${normalizedUrl}/v1/publish/${encodeURIComponent(subscription.deviceId)}/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
          const response = yield* HttpClientRequest.post(url).pipe(
            HttpClientRequest.bearerToken(subscription.publishToken),
            HttpClientRequest.bodyJson({ state: input.state }),
            Effect.flatMap(httpClient.execute),
            Effect.timeout("10 seconds"),
          );
          if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 410
          ) {
            revokedTokensByDeviceId.set(subscription.deviceId, subscription.publishToken);
          } else if (response.status < 200 || response.status >= 300) {
            yield* Effect.logWarning("push broker publish returned error status", {
              deviceId: subscription.deviceId,
              status: response.status,
            });
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("push broker publish failed", {
              deviceId: subscription.deviceId,
              cause,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );

    if (revokedTokensByDeviceId.size > 0) {
      yield* withSubscriptionStoreLock(
        input.secrets,
        Effect.gen(function* () {
          const current = yield* listPushBrokerSubscriptions(input.secrets);
          const next = current.filter(
            (item) => revokedTokensByDeviceId.get(item.deviceId) !== item.publishToken,
          );
          if (next.length !== current.length) {
            yield* savePushBrokerSubscriptions(input.secrets, next);
          }
        }),
      );
    }
  },
);
