import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  RelayDeliveryKind as RelayDeliveryKindSchema,
  type RelayDeliveryResult,
} from "@t3tools/contracts/relay";

import {
  sanitizeAgentActivityAggregateState,
  sanitizeApnsNotificationPayload,
} from "./agentActivityPayloads.ts";
import {
  expiresAtForJob,
  makeApnsDeliveryJobPayload,
  signApnsDeliveryJob,
  type ApnsDeliveryJobPayload,
  type SignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";
import * as RelayConfiguration from "../Config.ts";

export class ApnsDeliveryQueueSendError extends Schema.TaggedError<ApnsDeliveryQueueSendError>()(
  "ApnsDeliveryQueueSendError",
  {
    operation: Schema.Literals(["generate-job-id", "send"]),
    jobId: Schema.NullOr(Schema.String),
    kind: RelayDeliveryKindSchema,
    userId: Schema.String,
    deviceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to enqueue APNs ${this.kind.replaceAll("_", " ")} delivery during ${this.operation} for device ${this.deviceId}.`;
  }
}

export type ApnsDeliveryQueueError = ApnsDeliveryQueueSendError;

export class ApnsDeliveryQueueSender extends Context.Service<
  ApnsDeliveryQueueSender,
  {
    readonly send: (
      body: SignedApnsDeliveryJob,
    ) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/agentActivity/ApnsDeliveryQueue/ApnsDeliveryQueueSender") {}

export class ApnsDeliveryQueue extends Context.Service<
  ApnsDeliveryQueue,
  {
    readonly enqueueLiveActivity: (input: {
      readonly kind: Extract<
        ApnsDeliveryJobPayload["kind"],
        "live_activity_update" | "live_activity_end"
      >;
      readonly userId: string;
      readonly deviceId: string;
      readonly token: string;
      readonly bundleId?: string | null;
      readonly apsEnvironment?: "sandbox" | "production" | null;
      readonly aggregate: ApnsDeliveryJobPayload["aggregate"];
      readonly alert?: ApnsDeliveryJobPayload["alert"];
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryQueueError>;
    readonly enqueuePushNotification: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly token: string;
      readonly bundleId?: string | null;
      readonly apsEnvironment?: "sandbox" | "production" | null;
      readonly notification: NonNullable<ApnsDeliveryJobPayload["notification"]>;
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryQueueError>;
    readonly enqueueNotificationDismiss: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly token: string;
      readonly bundleId?: string | null;
      readonly apsEnvironment?: "sandbox" | "production" | null;
      readonly dismissal: NonNullable<ApnsDeliveryJobPayload["dismissal"]>;
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryQueueError>;
  }
>()("t3code-relay/agentActivity/ApnsDeliveryQueue") {}

const make = Effect.gen(function* () {
  const sender = yield* ApnsDeliveryQueueSender;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const mac = yield* Mac.Mac;

  const enqueueSignedJob = Effect.fnUntraced(function* (input: {
    readonly jobKind: ApnsDeliveryJobPayload["kind"];
    readonly deliveryKind: Exclude<RelayDeliveryKindSchema, "live_activity_start">;
    readonly userId: string;
    readonly deviceId: string;
    readonly token: string;
    readonly bundleId?: string | null;
    readonly apsEnvironment?: "sandbox" | "production" | null;
    readonly aggregate: ApnsDeliveryJobPayload["aggregate"];
    readonly notification?: ApnsDeliveryJobPayload["notification"];
    readonly dismissal?: ApnsDeliveryJobPayload["dismissal"];
    readonly alert?: ApnsDeliveryJobPayload["alert"];
  }) {
    const now = yield* DateTime.now;
    const jobId = yield* random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new ApnsDeliveryQueueSendError({
            operation: "generate-job-id",
            jobId: null,
            kind: input.deliveryKind,
            userId: input.userId,
            deviceId: input.deviceId,
            cause,
          }),
      ),
    );
    yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": jobId });
    const payload = makeApnsDeliveryJobPayload({
      kind: input.jobKind,
      userId: input.userId,
      deviceId: input.deviceId,
      token: input.token,
      bundleId: input.bundleId,
      apsEnvironment: input.apsEnvironment,
      aggregate: input.aggregate,
      notification: input.notification ?? null,
      dismissal: input.dismissal ?? null,
      alert: input.alert ?? null,
      jobId,
      createdAt: DateTime.formatIso(now),
      expiresAt: expiresAtForJob(now.epochMilliseconds),
    });
    const signed = yield* signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    }).pipe(Effect.provideService(Mac.Mac, mac));
    yield* sender.send(signed).pipe(
      Effect.mapError(
        (cause) =>
          new ApnsDeliveryQueueSendError({
            operation: "send",
            jobId,
            kind: input.deliveryKind,
            userId: input.userId,
            deviceId: input.deviceId,
            cause,
          }),
      ),
    );
    return {
      deviceId: input.deviceId,
      kind: input.deliveryKind,
      ok: true,
      queued: true,
      apnsStatus: null,
      apnsReason: null,
      apnsId: null,
    };
  });

  return ApnsDeliveryQueue.of({
    enqueueLiveActivity: Effect.fn("relay.apns_delivery_queue.enqueue_live_activity")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": input.kind,
        });
        return yield* enqueueSignedJob({
          ...input,
          jobKind: input.kind,
          deliveryKind: input.kind,
          aggregate:
            input.aggregate === null ? null : sanitizeAgentActivityAggregateState(input.aggregate),
        });
      },
    ),
    enqueuePushNotification: Effect.fn("relay.apns_delivery_queue.enqueue_push_notification")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": "push_notification",
          "relay.environment_id": input.notification.environmentId,
          "relay.thread_id": input.notification.threadId,
        });
        return yield* enqueueSignedJob({
          ...input,
          jobKind: "push_notification",
          deliveryKind: "push_notification",
          aggregate: null,
          notification: sanitizeApnsNotificationPayload(input.notification),
        });
      },
    ),
    enqueueNotificationDismiss: Effect.fn("relay.apns_delivery_queue.enqueue_notification_dismiss")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": "notification_dismiss",
          "relay.environment_id": input.dismissal.environmentId,
          "relay.thread_id": input.dismissal.threadId,
        });
        return yield* enqueueSignedJob({
          ...input,
          jobKind: "notification_dismiss",
          deliveryKind: "push_notification",
          aggregate: null,
          dismissal: input.dismissal,
        });
      },
    ),
  });
});

export const layer = Layer.effect(ApnsDeliveryQueue, make);
