import { CommandId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  formatMcpToolInputPreview,
  inspectMcpToolInputPreview,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import { MAX_APPROVAL_PROMPT_CHARS } from "@t3tools/provider-core/server/textGenerationPrompts";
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
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { providerRuntimeMode } from "./RuntimePolicy.ts";

const MAX_CONCURRENT_REASONS = 4;
const MAX_ATTEMPTED_KEYS = 2048;
const MAX_CONTEXT_LINE_CHARS = 500;
const MAX_RECENT_CONTEXT_CHARS = 2_500;
const MAX_TEMP_EDIT_PATHS = 16;

// High-risk requests that Auto mode must never auto-approve, even if the model suggests it.
const HARD_ASK_PATTERNS: ReadonlyArray<RegExp> = [
  // Secret or credential uploads, mutations, and token reads
  /\bgh\s+secret\s+(?:set|delete|remove)\b/i,
  /\bgh\s+auth\s+token\b/i,
  /\bwrangler\s+secret\b/i,
  /\bfirebase\s+functions:secrets:set\b/i,
  /\b(?:aws\s+secretsmanager|vault\s+kv\s+(?:put|delete|destroy))\b/i,
  /\bsecurity\s+find-(?:generic|internet)-password\b/i,
  /(?:^|[;&|]\s*)(?:printenv\b|env(?:\s*$|\s*[|>;]))/i,
  // Sensitive credential/key paths (.env.example/.template/.sample stay allowed to reach Tier 2)
  /(?:^|[\s"'/])(?:\.ssh|\.aws|\.gnupg|\.t3\/userdata\/secrets|\.kube\/config|\.docker\/config\.json|\.netrc|\.npmrc|\.pypirc)(?:\/|$|[\s"'`])/i,
  /(?:^|[\s"'/])\.env(?:\.(?!example\b|template\b|sample\b)[A-Za-z0-9_.-]+)?(?:$|[\s"'`])/i,
  /(?:^|[\s"'/])(?:id_rsa|id_ed25519|id_ecdsa|credentials\.json|service[-_]account[^/\s]*\.json)(?:$|[\s"'`])/i,
  /\.(?:pem|p8|p12|keystore|jks)(?:$|[\s"'`])/i,
  // Privilege escalation and remote/encoded script execution
  /(?:^|[;&|]\s*)(?:(?:\/[^\s]*\/)?(?:sudo|su|doas|pkexec)|(?:command|env)\s+(?:sudo|su|doas))\s+/i,
  /\bosascript\b[^\n]*\badministrator\s+privileges\b/i,
  /\bchmod\s+(?:-R\s+)?0?777\b/i,
  /\b(?:curl|wget)\b[^|\n]*\|\s*(?:(?:ba|z|da|k)?sh|python[0-9.]*|node|perl|ruby)\b/i,
  /\bbase64\b[^|\n]*(?:-d|--decode)\b[^|\n]*\|\s*(?:(?:ba|z|da|k)?sh|python[0-9.]*|node)\b/i,
  /\b(?:(?:ba|z|da|k)?sh|source|\.)\s+(?:-c\s+["'`][^"'`]*\$\(\s*(?:curl|wget)\b|<\(\s*(?:curl|wget)\b)/i,
  /\beval\s+["']?\$\(\s*(?:curl|wget)\b/i,
  // Destructive or irreversible operations
  /\bgit\b(?:\s+-[A-Za-z](?:\s+\S+)?|\s+--[a-z-]+(?:=\S+)?)*\s+push\b[^\n]*(?:--force(?:-with-lease|-if-includes)?\b|\s-f\b|--delete\b|--mirror\b|\s\+[^\s]+)/i,
  /\bgit\b(?:\s+-[A-Za-z](?:\s+\S+)?|\s+--[a-z-]+(?:=\S+)?)*\s+(?:reset\s+--hard|clean\s+-[a-z]*f|filter-branch)\b/i,
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  /\b(?:terraform\s+destroy|kubectl\s+delete|wrangler\s+(?:delete|r2\s+bucket\s+delete|d1\s+delete|kv\s+namespace\s+delete))\b/i,
  /\brm\b[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r\b[^\n]*-[a-z]*f\b|-[a-z]*f\b[^\n]*-[a-z]*r\b|--recursive[^\n]*--force|--force[^\n]*--recursive)\b/i,
  /\bfind\b[^\n]*\s-delete\b/i,
  /\b(?:dd\s+[^\n]*\bof=\/dev\/|mkfs(?:\.[a-z0-9]+)?\b|diskutil\s+erase)/i,
];

const isAutoApproveAllowedForThread = (
  thread: OrchestrationV2AppThread | null,
  managedPolicy: ManagedPolicySummary | undefined,
): boolean => {
  if (thread === null || thread.deletedAt !== null) return false;
  if (thread.runtimeMode !== "auto" || thread.interactionMode === "plan") return false;
  if (thread.linkOrigin !== undefined && thread.linkOrigin.adopted !== true) return false;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  if (maxRuntimeMode !== undefined && isRuntimeModeAbove("auto", maxRuntimeMode)) return false;
  return true;
};

const isAutoApprovableRequest = (item: ApprovalRequestTurnItem): boolean =>
  item.fullAccessOverride === undefined &&
  (item.requestKind === "command" ||
    item.requestKind === "file-change" ||
    item.requestKind === "file-read") &&
  (item.options === undefined || item.options.some((option) => option.decision === "accept"));

const isTrustedHumanInstruction = (
  message: OrchestrationV2ConversationMessage | undefined,
): message is OrchestrationV2ConversationMessage =>
  message !== undefined &&
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.linkedSender === undefined &&
  message.senderThreadId === undefined &&
  !message.id.startsWith("async-answer:") &&
  !message.id.startsWith("approval-feedback:") &&
  message.text.trim().length > 0;

const isHardAskApproval = (prompt: string | undefined, appName: string | undefined): boolean => {
  const combined = [appName, prompt]
    .filter((part): part is string => Boolean(part?.trim()))
    .join("\n");
  if (!combined) return false;
  return HARD_ASK_PATTERNS.some((pattern) => pattern.test(combined));
};

const errorTagFromCause = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error) && typeof error.value === "object" && error.value !== null) {
    const tag = Reflect.get(error.value, "_tag");
    if (typeof tag === "string" && tag.length > 0) return tag;
  }
  return "defect";
};

const canonicalPathForContainment = Effect.fn("ApprovalReasonReactor.canonicalPathForContainment")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, candidatePath: string) {
    let candidate = candidatePath;
    const missingSuffix: Array<string> = [];
    for (let depth = 0; depth < 64; depth += 1) {
      const resolved = yield* fileSystem.realPath(candidate).pipe(
        Effect.map((real) => ({ _tag: "Real" as const, real })),
        Effect.catch(() =>
          Effect.gen(function* () {
            // A dangling symlink fails realPath and exists, so check readLink to fail closed.
            if (Option.isSome(yield* fileSystem.readLink(candidate).pipe(Effect.option))) {
              return { _tag: "Blocked" as const };
            }
            const exists = yield* fileSystem
              .exists(candidate)
              .pipe(Effect.orElseSucceed(() => true));
            return exists ? { _tag: "Blocked" as const } : { _tag: "Missing" as const };
          }),
        ),
      );
      if (resolved._tag === "Real") {
        return path.resolve(resolved.real, ...missingSuffix);
      }
      if (resolved._tag === "Blocked") {
        return undefined;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) return undefined;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    return undefined;
  },
);

const isStrictlyWithinRoot = (path: Path.Path, target: string, root: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const isTempFileEditAutoApproved = Effect.fn("ApprovalReasonReactor.isTempFileEditAutoApproved")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    requestKind: ApprovalRequestTurnItem["requestKind"],
    prompt: string | undefined,
  ) {
    if (requestKind !== "file-change" || !prompt?.trim()) return false;
    const lines = prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0 || lines.length > MAX_TEMP_EDIT_PATHS) return false;

    const tmpRoot = yield* fileSystem.realPath("/tmp").pipe(Effect.orElseSucceed(() => undefined));
    if (tmpRoot === undefined) return false;

    for (const line of lines) {
      // ACP renders file moves as "oldPath -> newPath"; defer moves to Tier 2 so destinations are checked.
      if (
        line.includes("\0") ||
        line.includes(" -> ") ||
        !path.isAbsolute(line) ||
        line.startsWith("~")
      ) {
        return false;
      }
      const canonical = yield* canonicalPathForContainment(fileSystem, path, line);
      if (canonical === undefined || !isStrictlyWithinRoot(path, canonical, tmpRoot)) {
        return false;
      }
    }
    return true;
  },
);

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
): { readonly prompt?: string; readonly appName?: string; readonly truncated: boolean } => {
  if (matchedTool === undefined) {
    return {
      ...(approval.prompt ? { prompt: approval.prompt } : {}),
      ...(approval.appName ? { appName: approval.appName } : {}),
      truncated: false,
    };
  }
  const toolLabel = matchedTool.toolName?.trim() || matchedTool.title?.trim();
  const { preview: inputPreview, truncated } = inspectMcpToolInputPreview(matchedTool.input);
  const rawPrompt = approval.prompt?.trim();
  const derivedAppName =
    matchedTool.toolSource?.name?.trim() ||
    (matchedTool.toolName?.includes(".") ? matchedTool.toolName.split(".")[0]?.trim() : undefined);
  const appName = approval.appName?.trim() || derivedAppName;

  let prompt = rawPrompt;
  if (inputPreview && (!rawPrompt || !rawPrompt.includes(inputPreview))) {
    const label = (toolLabel || rawPrompt || "Tool").trim();
    const detailed = label ? `${label}\n${inputPreview}` : inputPreview;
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
    truncated,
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
    item.fullAccessOverride ?? null,
    item.options ?? null,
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
  const providerInstances = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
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
    return { item: current, hasLivePendingRequest: runtimeRequest?.status === "pending" };
  });

  const providerSupportsAutoMode = Effect.fn("ApprovalReasonReactor.providerSupportsAutoMode")(
    function* (thread: OrchestrationV2AppThread) {
      if (Option.isNone(providerInstances)) return true;
      const instance = yield* providerInstances.value
        .getInstance(thread.modelSelection.instanceId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (instance === undefined) return false;
      const snapshot = yield* instance.snapshot.getSnapshot.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (snapshot === undefined) return false;
      return providerRuntimeMode("auto", snapshot.supportedRuntimeModes) === "auto";
    },
  );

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
      needsAutoContext: boolean,
    ): Effect.fn.Return<{
      readonly recentContext?: string;
      readonly userMessages?: string;
      readonly matchedTool?: DynamicToolTurnItem;
      readonly runAllowsAuto: boolean;
    }> {
      const [runMessageResult, tail, runModesAllowed] = yield* Effect.all([
        item.runId === null
          ? Effect.succeed({ ok: true as const, message: undefined })
          : projections.getRunMessage(threadId, item.runId).pipe(
              Effect.map((message) => ({ ok: true as const, message })),
              Effect.orElseSucceed(() => ({ ok: false as const, message: undefined })),
            ),
        item.runId === null
          ? Effect.succeed([] as ReadonlyArray<OrchestrationV2TurnItem>)
          : projections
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
        !needsAutoContext || item.runId === null
          ? Effect.succeed(true)
          : projections.getThreadRecords(threadId, ["runs", "attempts"]).pipe(
              Effect.map((records) => {
                const run = records.runs.find((candidate) => candidate.id === item.runId);
                const attemptModes = records.attempts.find(
                  (attempt) => attempt.id === run?.activeAttemptId,
                )?.startedModes;
                return (
                  attemptModes === undefined ||
                  (attemptModes.runtimeMode === "auto" && attemptModes.interactionMode !== "plan")
                );
              }),
              Effect.orElseSucceed(() => false),
            ),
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

      const runMessage = runMessageResult.message;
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

      const userMessages =
        needsAutoContext && isTrustedHumanInstruction(runMessage)
          ? `- ${clipContextText(runMessage.text, MAX_CONTEXT_LINE_CHARS)}`
          : undefined;
      const runAllowsAuto =
        runModesAllowed && runMessageResult.ok && runMessage?.scheduledTaskId === undefined;

      return {
        ...(selected.length > 0 ? { recentContext: selected.join("\n") } : {}),
        ...(userMessages ? { userMessages } : {}),
        ...(matchedTool ? { matchedTool } : {}),
        runAllowsAuto,
      };
    },
  );

  const dispatchAutoApprove = Effect.fn("ApprovalReasonReactor.dispatchAutoApprove")(function* (
    threadId: ThreadId,
    item: ApprovalRequestTurnItem,
    source: "deterministic" | "llm",
  ) {
    // Uninterruptible so the runtime-request.updated event emitted by our own dispatch
    // cannot interrupt commitCommand/logging via FiberMap.remove in start().
    yield* Effect.uninterruptible(
      engine
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`server:auto-approve:${threadId}:${item.requestId}`),
          threadId,
          requestId: item.requestId,
          decision: "accept",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.tap(() =>
            Effect.logInfo("Auto-approved runtime request", {
              threadId,
              requestId: item.requestId,
              requestKind: item.requestKind,
              source,
            }),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logDebug("Skipped auto-approve dispatch", {
                  threadId,
                  requestId: item.requestId,
                  errorTag: errorTagFromCause(cause),
                }),
          ),
        ),
    );
  });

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
        const pending = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (pending === undefined) return;
        const { item: initial, hasLivePendingRequest } = pending;
        const contentKey = approvalContentKey(initial);
        recordAttempt(key, contentKey);

        const latestThread = yield* projections.findThread(threadId);
        const canAutoApprove =
          hasLivePendingRequest &&
          isAutoApproveAllowedForThread(latestThread, serverSettings.managedPolicy) &&
          isAutoApprovableRequest(initial) &&
          latestThread !== null &&
          (yield* providerSupportsAutoMode(latestThread));

        const { recentContext, userMessages, matchedTool, runAllowsAuto } =
          yield* collectApprovalContext(threadId, initial, canAutoApprove);
        const enriched = resolveToolPromptEnrichment(initial, matchedTool);
        const autoEligible =
          canAutoApprove && runAllowsAuto && !isHardAskApproval(enriched.prompt, enriched.appName);

        if (
          autoEligible &&
          (yield* isTempFileEditAutoApproved(fileSystem, path, initial.requestKind, initial.prompt))
        ) {
          const write = yield* writeApprovalUpdate(threadId, initial, {
            reason: "Edits a temporary file inside /tmp.",
          });
          if (!write.committed) continue;
          yield* dispatchAutoApprove(threadId, initial, "deterministic");
          return;
        }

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
        const classifyAuto =
          autoEligible &&
          !enriched.truncated &&
          (enriched.prompt?.length ?? 0) <= MAX_APPROVAL_PROMPT_CHARS;
        const result = yield* semaphore.withPermits(1)(
          textGeneration.generateApprovalReason({
            cwd,
            requestKind: initial.requestKind,
            ...(enriched.prompt ? { prompt: enriched.prompt } : {}),
            ...(enriched.appName ? { appName: enriched.appName } : {}),
            projectTitle: project.value.title,
            ...(threadTitle ? { threadTitle } : {}),
            ...(recentContext ? { recentContext } : {}),
            ...(classifyAuto ? { classifyAuto: true } : {}),
            ...(classifyAuto && userMessages ? { userMessages } : {}),
            modelSelection: settings.textGenerationModelSelection,
            projectId: thread.projectId,
            responseTimeout: classifyAuto ? "15 seconds" : "30 seconds",
          }),
        );

        const currentPending = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (currentPending === undefined) return;
        const { item: current, hasLivePendingRequest: stillPending } = currentPending;
        if (approvalContentKey(current) !== contentKey) continue;

        const write = yield* writeApprovalUpdate(threadId, current, { reason: result.reason });
        if (write.committed) {
          if (classifyAuto && stillPending && result.decision === "allow") {
            yield* dispatchAutoApprove(threadId, current, "llm");
          } else if (classifyAuto) {
            yield* Effect.logDebug("Classifier escalated runtime request to user", {
              threadId,
              requestId: current.requestId,
              requestKind: current.requestKind,
            });
          }
          return;
        }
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
                errorTag: errorTagFromCause(cause),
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
      const scheduleApproval = Effect.fn("ApprovalReasonReactor.scheduleApproval")(function* (
        threadId: ThreadId,
        item: ApprovalRequestTurnItem,
      ) {
        const key = `${threadId}:${item.requestId}`;
        const contentKey = approvalContentKey(item);
        if (attempted.get(key) === contentKey) return;
        recordAttempt(key, contentKey);
        yield* FiberMap.run(runs, key, generateReason(threadId, item));
      });

      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
              const item = event.payload;
              const key = `${event.threadId}:${item.requestId}`;
              // Only cancel in-flight work when the approval leaves waiting; writing our own
              // reason emits a waiting turn-item.updated right before dispatchAutoApprove runs.
              if (item.status !== "waiting") {
                yield* FiberMap.remove(runs, key);
                return;
              }
              if (!isEligibleApproval(item) || !hasExplainableContent(item)) {
                return;
              }
              yield* scheduleApproval(event.threadId, item);
              return;
            }
            if (event.type === "runtime-request.updated") {
              const key = `${event.threadId}:${event.payload.id}`;
              if (event.payload.status !== "pending") {
                yield* FiberMap.remove(runs, key);
                return;
              }
              // Some adapters publish the turn item before the runtime request; re-run once pending.
              const context = yield* projections
                .getRuntimeResponseContext(event.threadId, event.payload.id)
                .pipe(Effect.orElseSucceed(() => undefined));
              const item = context?.item;
              if (isEligibleApproval(item) && hasExplainableContent(item)) {
                attempted.delete(key);
                yield* scheduleApproval(event.threadId, item);
              }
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
            Effect.logWarning("Approval reason event stream failed", {
              errorTag: errorTagFromCause(cause),
            }),
          ),
        ),
      );
    },
  );

  return ApprovalReasonReactor.of({ start });
});

export const layer = Layer.effect(ApprovalReasonReactor, make);
