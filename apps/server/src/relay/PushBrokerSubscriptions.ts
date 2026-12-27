import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerRemovePushSubscriptionInput,
  ServerUpsertPushSubscriptionInput,
} from "@t3tools/contracts/rpc";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const PUSH_BROKER_SUBSCRIPTIONS_SECRET = "r5_push_broker_subscriptions";
const MAX_PUSH_BROKER_SUBSCRIPTIONS = 32;

const PushBrokerSubscriptionSchema = Schema.Struct({
  brokerUrl: Schema.String,
  deviceId: Schema.String,
  publishToken: Schema.String,
});
export type PushBrokerSubscription = typeof PushBrokerSubscriptionSchema.Type;

const PushBrokerSubscriptionsJson = Schema.fromJsonString(
  Schema.Array(PushBrokerSubscriptionSchema),
);
const decodeSubscriptions = Schema.decodeUnknownOption(PushBrokerSubscriptionsJson);
const encodeSubscriptions = Schema.encodeEffect(PushBrokerSubscriptionsJson);

function normalizeBrokerUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    const isLocalDev =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !isLocalDev) {
      return null;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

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

export const upsertPushBrokerSubscription = Effect.fn("PushBrokerSubscriptions.upsert")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  input: ServerUpsertPushSubscriptionInput,
): Effect.fn.Return<boolean> {
  const brokerUrl = normalizeBrokerUrl(input.brokerUrl);
  if (!brokerUrl) return false;
  const current = yield* listPushBrokerSubscriptions(secrets);
  const existing = current.find((item) => item.deviceId === input.deviceId);
  const changed =
    !existing || existing.brokerUrl !== brokerUrl || existing.publishToken !== input.publishToken;
  const next = [
    ...current.filter((item) => item.deviceId !== input.deviceId),
    { brokerUrl, deviceId: input.deviceId, publishToken: input.publishToken },
  ].slice(-MAX_PUSH_BROKER_SUBSCRIPTIONS);
  yield* savePushBrokerSubscriptions(secrets, next);
  return changed;
});

export const removePushBrokerSubscription = Effect.fn("PushBrokerSubscriptions.remove")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  input: ServerRemovePushSubscriptionInput,
) {
  const current = yield* listPushBrokerSubscriptions(secrets);
  const next = current.filter((item) => item.deviceId !== input.deviceId);
  if (next.length === current.length) return;
  yield* savePushBrokerSubscriptions(secrets, next);
});

export const publishToPushBrokerSubscriptions = Effect.fn("PushBrokerSubscriptions.publish")(
  function* (input: {
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly subscriptions: ReadonlyArray<PushBrokerSubscription>;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly state: RelayAgentActivityState | null;
  }) {
    const httpClient = yield* HttpClient.HttpClient;
    const revokedDeviceIds: string[] = [];

    yield* Effect.forEach(
      input.subscriptions,
      (subscription) =>
        Effect.gen(function* () {
          const url = `${subscription.brokerUrl}/v1/publish/${encodeURIComponent(subscription.deviceId)}/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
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
            revokedDeviceIds.push(subscription.deviceId);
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

    if (revokedDeviceIds.length > 0) {
      const revoked = new Set(revokedDeviceIds);
      const current = yield* listPushBrokerSubscriptions(input.secrets);
      const next = current.filter((item) => !revoked.has(item.deviceId));
      if (next.length !== current.length) {
        yield* savePushBrokerSubscriptions(input.secrets, next);
      }
    }
  },
);
