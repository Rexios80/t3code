import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  ThreadWatch,
  ThreadWatchUntil,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";

export type ThreadWatchTriggerReason = "settled" | "idle" | "archived" | "deleted";

export function threadWatchTriggerReason(
  target: Pick<
    OrchestrationV2ThreadShell,
    | "deletedAt"
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
    | "activeRunId"
    | "activityRunStatus"
    | "pendingBackgroundTasks"
  > | null,
  until: ThreadWatchUntil,
): ThreadWatchTriggerReason | null {
  if (target === null || target.deletedAt !== null) return "deleted";
  if (target.archivedAt !== null) return "archived";
  if (target.settledOverride === "settled" || target.settledAt !== null) return "settled";
  if (
    until === "idle" &&
    target.activeRunId === null &&
    target.activityRunStatus === null &&
    !backgroundWorkHoldsCompletion(target.pendingBackgroundTasks ?? [])
  ) {
    return "idle";
  }
  return null;
}

const reasonPhrase: Record<ThreadWatchTriggerReason, string> = {
  settled: "was settled",
  idle: "became idle",
  archived: "was archived",
  deleted: "was deleted",
};

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

export class ThreadWatchReactor extends Context.Service<
  ThreadWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ThreadWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const watchersByTarget = new Map<ThreadId, Set<ThreadId>>();
  const targetsByWatcher = new Map<ThreadId, Map<ThreadId, ThreadWatchUntil>>();

  const removeWatcherIndex = (watcherThreadId: ThreadId) => {
    const existing = targetsByWatcher.get(watcherThreadId);
    if (existing === undefined) return;
    for (const targetThreadId of existing.keys()) {
      const set = watchersByTarget.get(targetThreadId);
      if (set === undefined) continue;
      set.delete(watcherThreadId);
      if (set.size === 0) watchersByTarget.delete(targetThreadId);
    }
    targetsByWatcher.delete(watcherThreadId);
  };

  const syncWatcherIndex = (
    watcherThreadId: ThreadId,
    watches: ReadonlyArray<ThreadWatch> | undefined,
  ): ReadonlyArray<ThreadId> => {
    const previous = targetsByWatcher.get(watcherThreadId);
    const nextTargets = new Map<ThreadId, ThreadWatchUntil>(
      (watches ?? []).map((watch) => [watch.targetThreadId, watch.until]),
    );
    const changed: Array<ThreadId> = [];
    for (const [targetThreadId, until] of nextTargets) {
      if (previous?.get(targetThreadId) !== until) changed.push(targetThreadId);
    }
    removeWatcherIndex(watcherThreadId);
    if (nextTargets.size > 0) {
      targetsByWatcher.set(watcherThreadId, nextTargets);
      for (const targetThreadId of nextTargets.keys()) {
        let set = watchersByTarget.get(targetThreadId);
        if (set === undefined) {
          set = new Set();
          watchersByTarget.set(targetThreadId, set);
        }
        set.add(watcherThreadId);
      }
    }
    return changed;
  };

  const wakeWatcher = Effect.fn("ThreadWatchReactor.wakeWatcher")(function* (
    watcherThreadId: ThreadId,
    targetThreadId: ThreadId,
    targetShell: OrchestrationV2ThreadShell | null,
    forcedReason?: ThreadWatchTriggerReason,
  ) {
    const watcher = yield* projections.findThread(watcherThreadId);
    if (
      watcher === null ||
      watcher.deletedAt !== null ||
      watcher.archivedAt !== null ||
      watcher.settledOverride === "settled" ||
      watcher.settledAt !== null ||
      watcher.handoff?.state === "departed"
    ) {
      removeWatcherIndex(watcherThreadId);
      return;
    }
    // Mid-handoff threads reject message.dispatch; keep the watch in case handoff fails.
    if (watcher.handoff?.state === "departing") return;
    const watch = watcher.threadWatches?.find((entry) => entry.targetThreadId === targetThreadId);
    if (watch === undefined) {
      syncWatcherIndex(watcherThreadId, watcher.threadWatches);
      return;
    }
    const reason = forcedReason ?? threadWatchTriggerReason(targetShell, watch.until);
    if (reason === null) return;

    const label = targetShell?.title ?? watch.targetTitle ?? targetThreadId;
    const key = `${watcherThreadId}:${targetThreadId}:${watch.startedAt}`;
    const cleared = yield* Effect.exit(
      engine.dispatch({
        type: "thread.watch",
        commandId: CommandId.make(`server:thread-watch-end:${key}`),
        threadId: watcherThreadId,
        targetThreadId,
        watching: false,
        expectedStartedAt: watch.startedAt,
      }),
    );
    if (cleared._tag === "Failure") {
      yield* logFailure("clearing watched thread failed", { watcherThreadId, targetThreadId })(
        cleared.cause,
      );
      return;
    }
    if (!cleared.value.replayed && cleared.value.storedEvents.length === 0) return;

    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:thread-watch-wake:${key}`),
        threadId: watcherThreadId,
        messageId: MessageId.make(`message:thread-watch:${key}`),
        text: `Watched thread "${label}" (${targetThreadId}) ${reasonPhrase[reason]}, so T3 Code stopped watching it.${
          reason === "deleted"
            ? ""
            : ` Use t3_thread_read with threadId ${targetThreadId} if you need its final state.`
        }`,
        notification: {
          source: { kind: "monitor" },
          outcome: reason === "settled" || reason === "idle" ? "completed" : "updated",
          summary: `Thread "${label}" ${reasonPhrase[reason]}`,
          ...(reason === "deleted"
            ? {}
            : { threads: [{ threadId: targetThreadId, title: label }] }),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause(
          logFailure("waking thread watcher failed", { watcherThreadId, targetThreadId }),
        ),
      );
  });

  const checkTarget = Effect.fn("ThreadWatchReactor.checkTarget")(function* (
    targetThreadId: ThreadId,
    forcedReason?: ThreadWatchTriggerReason,
  ) {
    const watcherIds = [...(watchersByTarget.get(targetThreadId) ?? [])];
    if (watcherIds.length === 0) return;
    let targetShell: OrchestrationV2ThreadShell | null = null;
    if (forcedReason !== "deleted") {
      const read = yield* Effect.exit(engine.getThreadShell(targetThreadId));
      if (read._tag === "Failure") {
        yield* logFailure("reading watched thread failed", { targetThreadId })(read.cause);
        return;
      }
      targetShell = read.value;
    }
    yield* Effect.forEach(
      watcherIds,
      (watcherThreadId) =>
        wakeWatcher(watcherThreadId, targetThreadId, targetShell, forcedReason).pipe(
          Effect.catchCause(
            logFailure("thread watch wake failed", { watcherThreadId, targetThreadId }),
          ),
        ),
      { discard: true },
    );
  });

  const handle = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type === "thread.metadata-updated") {
      const changed = syncWatcherIndex(event.threadId, event.payload.threadWatches);
      if (changed.length > 0) {
        yield* Effect.forEach(changed, (targetThreadId) => checkTarget(targetThreadId), {
          discard: true,
        });
      }
    } else if (
      event.type === "thread.settled" ||
      event.type === "thread.archived" ||
      event.type === "thread.deleted"
    ) {
      removeWatcherIndex(event.threadId);
    }

    if (!watchersByTarget.has(event.threadId)) return;

    switch (event.type) {
      case "thread.settled":
        return yield* checkTarget(event.threadId, "settled");
      case "thread.archived":
        return yield* checkTarget(event.threadId, "archived");
      case "thread.deleted":
        return yield* checkTarget(event.threadId, "deleted");
      case "run.updated":
        if (!isTerminalRunStatus(event.payload.status)) return;
        return yield* checkTarget(event.threadId);
      case "turn-item.updated":
        if (!turnItemUpdateCanEndBackgroundWork(event.payload)) return;
        return yield* checkTarget(event.threadId);
      case "provider-thread.updated":
      case "subagent.updated":
      case "thread.pull-request-synced":
      case "thread.metadata-updated":
      case "run.background-work-cancelled":
        return yield* checkTarget(event.threadId);
      default:
        return;
    }
  });

  const start: ThreadWatchReactor["Service"]["start"] = Effect.fn("ThreadWatchReactor.start")(
    function* () {
      const initial = yield* projections
        .getThreadsWithThreadWatches()
        .pipe(
          Effect.catchCause((cause) =>
            logFailure("loading initial thread watches failed", {})(cause).pipe(Effect.as([])),
          ),
        );
      for (const thread of initial) {
        if (
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.settledOverride === "settled" ||
          thread.settledAt !== null
        ) {
          continue;
        }
        syncWatcherIndex(thread.id, thread.threadWatches);
      }
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          handle(event).pipe(
            Effect.catchCause(
              logFailure("thread watch event handling failed", {
                eventType: event.type,
                threadId: event.threadId,
              }),
            ),
          ),
        ).pipe(Effect.catchCause(logFailure("thread watch event stream failed", {}))),
      );
      if (watchersByTarget.size > 0) {
        yield* forkParked(
          Effect.forEach([...watchersByTarget.keys()], (targetThreadId) =>
            checkTarget(targetThreadId).pipe(
              Effect.catchCause(
                logFailure("initial thread watch reconciliation failed", { targetThreadId }),
              ),
            ),
          ),
        );
      }
    },
  );

  return { start } satisfies ThreadWatchReactor["Service"];
});

export const layer = Layer.effect(ThreadWatchReactor, make);
