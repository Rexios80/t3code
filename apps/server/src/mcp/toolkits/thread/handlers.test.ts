import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadWatchReactor from "../../../orchestration-v2/ThreadWatchReactor.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

it.effect("t3_thread_watch wakes watcher on target settlement and clears on Stop", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const watcherId = ThreadId.make("thread:docs-watcher");
  const targetId = ThreadId.make("thread:logger-target");
  const secondTargetId = ThreadId.make("thread:second-target");
  const settledId = ThreadId.make("thread:already-settled");
  const projectId = ProjectId.make("project:thread-watch");
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const base = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-thread-watch",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "thread:thread-watch",
      thread: {
        threadId: watcherId,
        providerInstanceId: instanceId,
        providerSessionId: "session:thread-watch",
        subagent: false,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  const layer = Layer.mergeAll(
    base,
    McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provide(base)),
    ThreadWatchReactor.layer.pipe(Layer.provide(base)),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* ThreadWatchReactor.ThreadWatchReactor;
    const toolkit = yield* ThreadToolkit;

    yield* reactor.start();

    for (const [threadId, title] of [
      [watcherId, "Outdated docs cleanup"],
      [targetId, "HiveLogger warning refactor"],
      [secondTargetId, "Second active thread"],
      [settledId, "Already done"],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title,
        modelSelection: { instanceId, model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-already"),
      threadId: settledId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-watcher"),
      threadId: watcherId,
      messageId: MessageId.make("msg:start-watcher"),
      text: "watch target",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const callWatch = (input: {
      readonly threadId: ThreadId;
      readonly watching?: boolean;
      readonly until?: "settled" | "idle";
    }) =>
      toolkit.handle("t3_thread_watch", input).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((items) => items[0]?.result),
      );

    const wakeSeen = yield* Deferred.make<void>();
    const listener = yield* Stream.runForEach(orchestrator.streamStoredEvents, (stored) =>
      stored.event.threadId === watcherId &&
      stored.event.type === "message.updated" &&
      stored.event.payload.text.includes("was settled")
        ? Deferred.succeed(wakeSeen, undefined).pipe(Effect.asVoid)
        : Effect.void,
    ).pipe(Effect.forkScoped);
    // Let the forked reactor and listener fibers subscribe before dispatching watch + settle.
    yield* Effect.yieldNow;

    expect(yield* callWatch({ threadId: settledId })).toMatchObject({
      watching: false,
      alreadyMet: true,
      state: "settled",
    });
    expect(yield* callWatch({ threadId: targetId })).toMatchObject({
      threadId: targetId,
      title: "HiveLogger warning refactor",
      watching: true,
      until: "settled",
    });

    const activeRunId = (yield* orchestrator.getThreadShell(watcherId))?.activeRunId;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("end-watcher"),
      threadId: watcherId,
      runId: activeRunId!,
    });

    expect((yield* orchestrator.getThreadShell(watcherId))?.pendingBackgroundTasks).toEqual([
      {
        taskId: `thread-watch:${targetId}`,
        description: 'Watching thread "HiveLogger warning refactor"',
        kind: "monitor",
        awaited: true,
      },
    ]);

    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-target"),
      threadId: targetId,
    });
    yield* Deferred.await(wakeSeen);
    yield* Fiber.interrupt(listener);

    const afterWake = yield* orchestrator.getThreadProjection(watcherId);
    expect(afterWake.thread.threadWatches).toBeUndefined();
    expect(afterWake.messages.some((m) => m.text.includes("was settled"))).toBe(true);

    // Stop clears both PR watches and thread watches together without restoring PR watches.
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("pr-watch-before-stop"),
      threadId: watcherId,
      host: "github.com",
      repository: "acme/repo",
      number: 99,
      watching: true,
      wakeOn: "ended",
      link: { url: "https://github.com/acme/repo/pull/99", source: "agent" },
    });
    yield* orchestrator.dispatch({
      type: "thread.watch",
      commandId: CommandId.make("watch-before-stop"),
      threadId: watcherId,
      targetThreadId: secondTargetId,
      watching: true,
      until: "settled",
      targetTitle: "Second active thread",
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-watcher"),
      threadId: watcherId,
    });
    const afterStop = yield* projections.getThread(watcherId);
    expect(afterStop.threadWatches).toBeUndefined();
    expect(afterStop.pullRequests?.[0]?.watch).toBeUndefined();
  }).pipe(Effect.provide(layer));
});
