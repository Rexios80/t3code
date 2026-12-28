import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  formatMcpToolApprovalDetail,
  formatMcpToolInputPreview,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const MAX_CONCURRENT_REASONS = 4;
const MAX_ATTEMPTED_KEYS = 2048;
const MAX_CONTEXT_LINE_CHARS = 500;
const MAX_RECENT_CONTEXT_CHARS = 2_500;

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

const clipContextText = (value: string, maxChars: number): string => {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) return normalized;
  return `${graphemePrefix(normalized, maxChars - 1).trimEnd()}…`;
};

const formatContextItem = (item: OrchestrationV2TurnItem): string | undefined => {
  switch (item.type) {
    case "user_message": {
      const text = item.text.trim();
      return text ? `User: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "assistant_message": {
      const text = item.text.trim();
      return text ? `Assistant: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "reasoning": {
      const text = item.text.trim();
      return text ? `Agent reasoning: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "command_execution": {
      const command = item.input.trim();
      const description = item.description?.trim();
      const text = description && command ? `${description}: ${command}` : description || command;
      return text
        ? `Previous command: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}`
        : undefined;
    }
    case "file_change": {
      const label = item.operation ? `${item.operation} ${item.fileName}` : item.fileName;
      return `Previous file change: ${clipContextText(label, MAX_CONTEXT_LINE_CHARS)}`;
    }
    case "dynamic_tool": {
      const name = item.toolName?.trim() || item.title?.trim();
      if (!name) return undefined;
      const preview = formatMcpToolInputPreview(item.input, { maxChars: 240 });
      const text = preview ? `${name} ${preview}` : name;
      return `Previous tool: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}`;
    }
    default:
      return undefined;
  }
};

type DynamicToolTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

const matchesApprovalTool = (
  candidate: OrchestrationV2TurnItem,
  approval: ApprovalRequestTurnItem,
): candidate is DynamicToolTurnItem =>
  candidate.type === "dynamic_tool" &&
  approval.nativeItemRef !== null &&
  candidate.nativeItemRef !== null &&
  candidate.nativeItemRef.driver === approval.nativeItemRef.driver &&
  candidate.nativeItemRef.nativeId === approval.nativeItemRef.nativeId;

const resolveToolPromptEnrichment = (
  approval: ApprovalRequestTurnItem,
  matchedTool: DynamicToolTurnItem | undefined,
): { readonly prompt?: string; readonly appName?: string } => {
  if (matchedTool === undefined) {
    return {
      ...(approval.prompt ? { prompt: approval.prompt } : {}),
      ...(approval.appName ? { appName: approval.appName } : {}),
    };
  }
  const toolLabel = matchedTool.toolName?.trim() || matchedTool.title?.trim();
  const inputPreview = formatMcpToolInputPreview(matchedTool.input);
  const rawPrompt = approval.prompt?.trim();
  const derivedAppName =
    matchedTool.toolSource?.name?.trim() ||
    (matchedTool.toolName?.includes(".") ? matchedTool.toolName.split(".")[0]?.trim() : undefined);
  const appName = approval.appName?.trim() || derivedAppName;

  let prompt = rawPrompt;
  if (inputPreview && (!rawPrompt || !rawPrompt.includes(inputPreview))) {
    const detailed = formatMcpToolApprovalDetail(
      toolLabel || rawPrompt || "Tool",
      matchedTool.input,
    );
    prompt =
      rawPrompt &&
      !detailed.startsWith(rawPrompt) &&
      !/^MCP Tool\b/i.test(rawPrompt) &&
      rawPrompt !== toolLabel
        ? `${rawPrompt}\n${detailed}`
        : detailed;
  } else if (!rawPrompt && toolLabel) {
    prompt = toolLabel;
  }

  return {
    ...(prompt ? { prompt } : {}),
    ...(appName ? { appName } : {}),
  };
};

const hasExplainableContent = (item: ApprovalRequestTurnItem) =>
  Boolean(item.prompt?.trim() || item.appName?.trim());

const approvalContentKey = (item: ApprovalRequestTurnItem) =>
  JSON.stringify([
    item.requestKind,
    item.prompt ?? null,
    item.reason ?? null,
    item.appName ?? null,
    item.pushHooks === undefined ? 0 : 1,
  ]);

const isEligibleApproval = (
  item: OrchestrationV2TurnItem | null | undefined,
): item is ApprovalRequestTurnItem =>
  item != null &&
  item.type === "approval_request" &&
  item.status === "waiting" &&
  !item.reason?.trim() &&
  item.pushHooks === undefined;

export class ApprovalReasonReactor extends Context.Service<
  ApprovalReasonReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ApprovalReasonReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_REASONS);

  const attempted = new Map<string, string>();
  const recordAttempt = (key: string, contentKey: string) => {
    if (!attempted.has(key) && attempted.size >= MAX_ATTEMPTED_KEYS) {
      const oldest = attempted.keys().next().value;
      if (oldest !== undefined) attempted.delete(oldest);
    }
    attempted.set(key, contentKey);
  };

  const loadPendingApproval = Effect.fn("ApprovalReasonReactor.loadPendingApproval")(function* (
    threadId: ThreadId,
    itemId: TurnItemId,
    requestId: ApprovalRequestTurnItem["requestId"],
  ) {
    const [current, runtimeRequest] = yield* Effect.all([
      projections.getTurnItem({ threadId, itemId }),
      projections.getRuntimeRequest(threadId, requestId),
    ]);
    if (
      !isEligibleApproval(current) ||
      !hasExplainableContent(current) ||
      (runtimeRequest !== undefined && runtimeRequest.status !== "pending")
    ) {
      return undefined;
    }
    return current;
  });

  const writeApprovalUpdate = Effect.fn("ApprovalReasonReactor.writeApprovalUpdate")(function* (
    threadId: ThreadId,
    expected: ApprovalRequestTurnItem,
    patch: { readonly reason?: string; readonly reasonGenerating?: true },
  ) {
    const id = yield* idAllocator.allocate.event({ threadId });
    const now = yield* DateTime.now;
    const { reasonGenerating: _omit, ...base } = expected;
    return yield* eventSink.writeIfTurnItemUnchanged({
      expected,
      events: [
        {
          id,
          type: "turn-item.updated",
          threadId,
          ...(expected.runId === null ? {} : { runId: expected.runId }),
          ...(expected.nodeId === null ? {} : { nodeId: expected.nodeId }),
          occurredAt: now,
          payload: { ...base, ...patch, updatedAt: now },
        },
      ],
    });
  });

  const collectApprovalContext = Effect.fn("ApprovalReasonReactor.collectApprovalContext")(
    function* (
      threadId: ThreadId,
      item: ApprovalRequestTurnItem,
    ): Effect.fn.Return<{
      readonly recentContext?: string;
      readonly matchedTool?: DynamicToolTurnItem;
    }> {
      if (item.runId === null) return {};
      const [runMessage, tail] = yield* Effect.all([
        projections.getRunMessage(threadId, item.runId).pipe(Effect.orElseSucceed(() => undefined)),
        projections
          .getTurnItemTail(threadId, {
            runIds: [item.runId],
            types: [
              "user_message",
              "assistant_message",
              "reasoning",
              "command_execution",
              "file_change",
              "dynamic_tool",
            ],
            limit: 10,
            before: { ordinal: item.ordinal, id: item.id },
          })
          .pipe(Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2TurnItem> => [])),
      ]);

      const lines: Array<string> = [];
      let hasUserMessage = false;
      let matchedTool: DynamicToolTurnItem | undefined;
      for (const candidate of [...tail].reverse()) {
        if (matchesApprovalTool(candidate, item)) {
          matchedTool = candidate;
          continue;
        }
        const line = formatContextItem(candidate);
        if (line === undefined) continue;
        if (candidate.type === "user_message") hasUserMessage = true;
        lines.push(line);
      }

      const fallbackMessage = runMessage?.text.trim();
      if (!hasUserMessage && fallbackMessage) {
        lines.unshift(`User request: ${clipContextText(fallbackMessage, MAX_CONTEXT_LINE_CHARS)}`);
      }

      const selected: Array<string> = [];
      let totalLength = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!;
        const addedLength = selected.length === 0 ? line.length : line.length + 1;
        if (totalLength + addedLength > MAX_RECENT_CONTEXT_CHARS) break;
        selected.unshift(line);
        totalLength += addedLength;
      }

      return {
        ...(selected.length > 0 ? { recentContext: selected.join("\n") } : {}),
        ...(matchedTool ? { matchedTool } : {}),
      };
    },
  );

  const generateReason = Effect.fn("ApprovalReasonReactor.generateReason")(
    function* (threadId: ThreadId, item: ApprovalRequestTurnItem) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null) return;

      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return;

      const key = `${threadId}:${item.requestId}`;
      const worktreePath = thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const cwd = worktreeExists ? worktreePath : project.value.workspaceRoot;
      const threadTitle = thread.title.trim();

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const initial = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (initial === undefined) return;
        const contentKey = approvalContentKey(initial);
        recordAttempt(key, contentKey);

        if (initial.reasonGenerating !== true) {
          const startWrite = yield* writeApprovalUpdate(threadId, initial, {
            reasonGenerating: true,
          });
          if (!startWrite.committed) continue;
        }

        const settings = resolveProjectSettings(
          yield* serverSettings.getSettings,
          thread.projectId,
        ).settings;
        const { recentContext, matchedTool } = yield* collectApprovalContext(threadId, initial);
        const enriched = resolveToolPromptEnrichment(initial, matchedTool);
        const result = yield* semaphore.withPermits(1)(
          textGeneration.generateApprovalReason({
            cwd,
            requestKind: initial.requestKind,
            ...(enriched.prompt ? { prompt: enriched.prompt } : {}),
            ...(enriched.appName ? { appName: enriched.appName } : {}),
            projectTitle: project.value.title,
            ...(threadTitle ? { threadTitle } : {}),
            ...(recentContext ? { recentContext } : {}),
            modelSelection: settings.textGenerationModelSelection,
            projectId: thread.projectId,
            responseTimeout: "30 seconds",
          }),
        );

        const current = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (current === undefined) return;
        if (approvalContentKey(current) !== contentKey) continue;

        const write = yield* writeApprovalUpdate(threadId, current, { reason: result.reason });
        if (write.committed) return;
      }
    },
    (effect, threadId, item) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Approval reason generation failed", {
                threadId,
                requestId: item.requestId,
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const current = yield* projections.getTurnItem({ threadId, itemId: item.id });
                    if (isEligibleApproval(current) && current.reasonGenerating === true) {
                      yield* writeApprovalUpdate(threadId, current, {});
                    }
                  }).pipe(Effect.ignoreCause),
                ),
              ),
        ),
      ),
  );

  const start: ApprovalReasonReactor["Service"]["start"] = Effect.fn("ApprovalReasonReactor.start")(
    function* () {
      const runs = yield* FiberMap.make<string>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
              const item = event.payload;
              const key = `${event.threadId}:${item.requestId}`;
              if (!isEligibleApproval(item) || !hasExplainableContent(item)) {
                yield* FiberMap.remove(runs, key);
                return;
              }
              const contentKey = approvalContentKey(item);
              if (attempted.get(key) === contentKey) return;
              recordAttempt(key, contentKey);
              yield* FiberMap.run(runs, key, generateReason(event.threadId, item));
              return;
            }
            if (event.type === "runtime-request.updated" && event.payload.status !== "pending") {
              yield* FiberMap.remove(runs, `${event.threadId}:${event.payload.id}`);
              return;
            }
            if (event.type === "thread.deleted") {
              const prefix = `${event.threadId}:`;
              for (const [key] of runs) {
                if (key.startsWith(prefix)) yield* FiberMap.remove(runs, key);
              }
            }
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Approval reason event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return ApprovalReasonReactor.of({ start });
});

export const layer = Layer.effect(ApprovalReasonReactor, make);
