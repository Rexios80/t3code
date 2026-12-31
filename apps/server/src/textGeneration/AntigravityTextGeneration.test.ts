import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { type AcpError, AcpRequestError } from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import { expect } from "vite-plus/test";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";

import {
  type AntigravityTextGenerationOptions,
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "./AntigravityTextGeneration.ts";

type TextRuntime = Effect.Success<ReturnType<AntigravityTextGenerationOptions["makeRuntime"]>>;

const requestContext = { requestId: "test-request", method: "test" };
const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const makeTestSessionId = (index: number) =>
  index === 0 ? SESSION_ID : `047c62f6-607b-44db-bfbe-${String(index).padStart(12, "0")}`;
const modelSelection = {
  instanceId: ProviderInstanceId.make("antigravity-test"),
  model: "gemini-test",
};
const encodeMetadata = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

interface PromptContext {
  readonly emit: (
    update: AcpSchema.SessionNotification["update"],
    sessionId?: string,
  ) => Effect.Effect<void, AcpError>;
  permission: Parameters<TextRuntime["handleRequestPermission"]>[0];
  readFile: Parameters<TextRuntime["handleReadTextFile"]>[0];
  createTerminal: Parameters<TextRuntime["handleCreateTerminal"]>[0];
  readonly cwd: string;
  readonly sessionId: string;
  readonly request: Parameters<TextRuntime["prompt"]>[0];
  readonly turnIndex: number;
}

const makeFixture = Effect.fn("makeAntigravityTextGenerationFixture")(function* (
  options: {
    readonly outputs?: ReadonlyArray<string>;
    readonly prompt?: (context: PromptContext) => Effect.Effect<AcpSchema.PromptResponse, AcpError>;
    readonly onStart?: Effect.Effect<void>;
    readonly sessionId?: string;
    readonly startupSkills?: boolean;
    readonly initialModel?: string;
    readonly rejectThinkingUpdate?: boolean;
    readonly catalogLevel?: string | undefined;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-test-" });
  const serviceScope = yield* Scope.fork(yield* Effect.scope);
  const profileDirectory = path.join(root, "profile");
  const projectDirectory = path.join(root, "project");
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  const sessionBase = path.join(conversations, SESSION_ID);
  const brainDirectory = path.join(profileDirectory, "antigravity-acp", "brain", SESSION_ID);
  yield* fs.makeDirectory(projectDirectory, { recursive: true });
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(path.join(projectDirectory, "keep.txt"), "untouched");
  yield* fs.writeFileString(path.join(conversations, "user-session.db"), "keep native history");
  const enteredPrompt = yield* Deferred.make<void>();
  const activeStops = new Set<Effect.Effect<void>>();
  const sessionEnded = yield* Queue.unbounded<void>();
  const state = {
    workspaces: [] as Array<string>,
    sessionIds: [] as Array<string>,
    closed: [] as Array<string>,
    prompts: [] as Array<Parameters<TextRuntime["prompt"]>[0]>,
    promptWorkspaces: [] as Array<string>,
    selectedModels: [] as Array<string>,
    selectedModes: [] as Array<string>,
    promptThinkingLevels: [] as Array<string>,
    thinkingUpdates: [] as Array<string>,
    nativeFilesAtClose: [] as Array<boolean>,
    cancellations: 0,
  };
  const outputs = [...(options.outputs ?? ['{"title":"Repair login"}'])];
  const incoming: Omit<PromptContext, "cwd" | "emit" | "sessionId" | "request" | "turnIndex"> = {
    permission: () => Effect.die("No permission handler."),
    readFile: () => Effect.die("No file handler."),
    createTerminal: () => Effect.die("No terminal handler."),
  };

  const withProcess: AntigravityTextGenerationOptions["withProcess"] = (stop, task) =>
    Effect.gen(function* () {
      activeStops.add(stop);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          activeStops.delete(stop);
        }).pipe(Effect.andThen(Queue.offer(sessionEnded, undefined)), Effect.asVoid),
      );
      return yield* task;
    });

  const stopProcesses = Effect.suspend(() =>
    Effect.forEach(Array.from(activeStops), (stop) => stop, {
      discard: true,
      concurrency: "unbounded",
    }),
  );

  let nextSessionIndex = 0;
  let totalTurns = 0;

  const sessionFilesFor = (id: string) => ({
    base: path.join(conversations, id),
    brain: path.join(profileDirectory, "antigravity-acp", "brain", id),
  });

  const makeRuntime: AntigravityTextGenerationOptions["makeRuntime"] = (cwd) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
      const sessionIndex = nextSessionIndex++;
      const nativeSessionId = options.sessionId ?? makeTestSessionId(sessionIndex);
      const files =
        options.sessionId !== undefined
          ? { base: sessionBase, brain: brainDirectory }
          : sessionFilesFor(nativeSessionId);
      state.workspaces.push(cwd);
      state.sessionIds.push(nativeSessionId);
      expect(yield* fs.readDirectory(cwd).pipe(Effect.orDie)).toEqual([]);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          state.nativeFilesAtClose.push(yield* fs.exists(`${files.base}.db`).pipe(Effect.orDie));
          state.closed.push(cwd);
        }),
      );
      let sessionUpdate: Parameters<TextRuntime["handleSessionUpdate"]>[0] = () => Effect.void;
      let currentModel = options.initialModel ?? modelSelection.model;
      let thinkingLevel = "high";

      return {
        start: () =>
          Effect.gen(function* () {
            if (options.onStart) {
              yield* options.onStart;
            }
            if (options.startupSkills) {
              for (const directory of [".agents", ".gemini"]) {
                yield* fs.makeDirectory(path.join(cwd, directory, "skills"), { recursive: true });
              }
            }
            yield* fs.makeDirectory(files.brain, { recursive: true });
            yield* fs.writeFileString(`${files.base}.db`, "helper session");
            yield* fs.writeFileString(`${files.base}.db-wal`, "helper journal");
            const metadata = yield* encodeMetadata({ cwd });
            yield* fs.writeFileString(`${files.base}.meta`, metadata);
            yield* fs.writeFileString(path.join(files.brain, "output.txt"), "helper artifact");
            return {
              sessionId: nativeSessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId: nativeSessionId },
              modelConfigId: "model",
            };
          }).pipe(Effect.orDie),
        setMode: (mode) =>
          Effect.sync(() => {
            state.selectedModes.push(mode);
            return {};
          }),
        getConfigOptions: Effect.sync(() => {
          const config: Array<AcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: currentModel,
              options: [
                { value: modelSelection.model, name: "Gemini test" },
                { value: "gemini-native-default", name: "Gemini native default" },
              ],
            },
          ];
          if (currentModel === modelSelection.model) {
            config.push({
              id: "thinking_level",
              name: "Thinking level",
              category: "thought_level",
              type: "select",
              currentValue: thinkingLevel,
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            });
          }
          return config;
        }),
        getEvents: () => Stream.fromQueue(events),
        setConfigOption: (id, value, writeOptions) =>
          Effect.gen(function* () {
            const current = id === "model" ? currentModel : thinkingLevel;
            if (value === current && writeOptions?.resendCurrentValue !== true) {
              return { configOptions: [] };
            }
            if (id === "model" && typeof value === "string") {
              state.selectedModels.push(value);
              currentModel = value;
            }
            if (id === "thinking_level" && typeof value === "string") {
              state.thinkingUpdates.push(value);
              if (options.rejectThinkingUpdate) {
                return yield* AcpRequestError.invalidParams(
                  "Thinking level is no longer available.",
                );
              }
              thinkingLevel = value;
            }
            return { configOptions: [] };
          }),
        prompt: (request) =>
          Effect.gen(function* () {
            const turnIndex = totalTurns++;
            state.prompts.push(request);
            state.promptWorkspaces.push(cwd);
            state.promptThinkingLevels.push(thinkingLevel);
            yield* Deferred.succeed(enteredPrompt, undefined);
            const emit: PromptContext["emit"] = (update, sessionId = nativeSessionId) =>
              sessionUpdate({ sessionId, update });
            if (options.prompt) {
              return yield* options.prompt({
                emit,
                ...incoming,
                cwd,
                sessionId: nativeSessionId,
                request,
                turnIndex,
              });
            }
            const output = outputs.shift() ?? '{"title":"Repair login"}';
            yield* emit({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Choose concise text." },
            });
            yield* emit(
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "unrelated session" },
              },
              "another-session",
            );
            for (const text of [output.slice(0, 9), output.slice(9)]) {
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              });
            }
            return { stopReason: "end_turn" };
          }),
        cancel: Effect.gen(function* () {
          state.cancellations += 1;
          const acknowledge = yield* Deferred.make<void>();
          yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
          yield* Deferred.await(acknowledge);
        }),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }),
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            incoming.permission = handler;
          }),
        handleElicitation: () => Effect.void,
        handleReadTextFile: (handler) =>
          Effect.sync(() => {
            incoming.readFile = handler;
          }),
        handleWriteTextFile: () => Effect.void,
        handleCreateTerminal: (handler) =>
          Effect.sync(() => {
            incoming.createTerminal = handler;
          }),
        handleTerminalOutput: () => Effect.void,
        handleTerminalWaitForExit: () => Effect.void,
        handleTerminalKill: () => Effect.void,
        handleTerminalRelease: () => Effect.void,
        handleUnknownExtRequest: () => Effect.void,
      } satisfies TextRuntime;
    });

  const textGeneration = yield* makeAntigravityTextGeneration({
    profileDirectory,
    makeRuntime,
    withProcess,
    models: Effect.succeed([
      {
        slug: modelSelection.model,
        name: "Gemini test",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thinking_level",
              label: "Thinking level",
              type: "select",
              role: "reasoning",
              currentValue: options.catalogLevel ?? "high",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ]),
  }).pipe(Effect.provideService(Scope.Scope, serviceScope));

  const titleInput = { cwd: projectDirectory, message: "Repair Google login", modelSelection };
  const closeService = Scope.close(serviceScope, Exit.void);

  const assertSessionFilesRemoved = (id: string) =>
    Effect.gen(function* () {
      const files = sessionFilesFor(id);
      expect(yield* fs.exists(`${files.base}.db`)).toBe(false);
      expect(yield* fs.exists(`${files.base}.db-wal`)).toBe(false);
      expect(yield* fs.exists(`${files.base}.meta`)).toBe(false);
      expect(yield* fs.exists(files.brain)).toBe(false);
    });

  const assertCleaned = Effect.gen(function* () {
    expect(new Set(state.closed)).toEqual(new Set(state.workspaces));
    expect(state.closed).toHaveLength(state.workspaces.length);
    for (const workspace of state.workspaces) {
      expect(yield* fs.exists(workspace)).toBe(false);
    }
    const idsToCheck = state.sessionIds.length > 0 ? state.sessionIds : [SESSION_ID];
    for (const id of idsToCheck) {
      yield* assertSessionFilesRemoved(id);
    }
    expect(yield* fs.readFileString(path.join(projectDirectory, "keep.txt"))).toBe("untouched");
    expect(yield* fs.readFileString(path.join(conversations, "user-session.db"))).toBe(
      "keep native history",
    );
  });

  return {
    fs,
    path,
    profileDirectory,
    projectDirectory,
    sessionBase,
    brainDirectory,
    state,
    incoming,
    enteredPrompt,
    textGeneration,
    titleInput,
    closeService,
    stopProcesses,
    awaitSessionEnd: Queue.take(sessionEnded),
    sessionFilesFor,
    assertSessionFilesRemoved,
    assertCleaned,
  };
});

it.layer(NodeServices.layer)("AntigravityTextGeneration", (it) => {
  it.effect(
    "reuses one warm session across routine helper types and cleans up on scope close",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          startupSkills: true,
          outputs: [
            '{"subject":"  Repair Google login.\\nExtra line","body":"  Keep the remote callback.  ","branch":"Repair Login"}',
            '```json\n{"title":" Repair Google login\\nExtra line","body":"  ## Summary\\nSupport remote callbacks.  "}\n```',
            '{"branch":" Repair Google Login "}',
            '{"title":"  \\"Repair Google login\\"  "}',
            '{"shouldSettle":true,"reason":"PR merged"}',
            '{"transcription":"Repair Google login."}',
            '{"suggestion":"Run the login test suite"}',
          ],
        });
        const common = { cwd: fixture.projectDirectory, modelSelection };
        expect(
          yield* fixture.textGeneration.generateCommitMessage({
            ...common,
            branch: "feature/login",
            stagedSummary: "M login.ts",
            stagedPatch: "+handleRemoteCallback()",
            includeBranch: true,
          }),
        ).toEqual({
          subject: "Repair Google login",
          body: "Keep the remote callback.",
          branch: "feature/repair-login",
        });
        expect(
          yield* fixture.textGeneration.generatePrContent({
            ...common,
            baseBranch: "main",
            headBranch: "feature/login",
            commitSummary: "Repair login",
            diffSummary: "M login.ts",
            diffPatch: "+handleRemoteCallback()",
          }),
        ).toEqual({ title: "Repair Google login", body: "## Summary\nSupport remote callbacks." });
        expect(
          yield* fixture.textGeneration.generateBranchName({
            ...common,
            message: "Repair Google login",
          }),
        ).toEqual({ branch: "repair-google-login" });
        expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
          title: "Repair Google login",
        });
        expect(
          yield* fixture.textGeneration.generateThreadSettlementDecision({
            ...common,
            threadTitle: "Repair login",
            pullRequestState: "merged",
            conversation: "User: ship it\nAssistant: merged.",
          }),
        ).toEqual({ shouldSettle: true, reason: "PR merged" });
        expect(
          yield* fixture.textGeneration.generateTranscriptionPostProcessing({
            ...common,
            prompt: "repair google login",
          }),
        ).toEqual({ transcription: "Repair Google login." });
        expect(
          yield* fixture.textGeneration.generatePromptSuggestion({
            ...common,
            conversation: "Assistant: fixed login.",
          }),
        ).toEqual({ suggestion: "Run the login test suite" });

        // All 7 routine operations reused the single warm session.
        expect(fixture.state.workspaces).toHaveLength(1);
        expect(fixture.state.workspaces).not.toContain(fixture.projectDirectory);
        expect(fixture.state.closed).toEqual([]);
        expect(fixture.state.selectedModes).toEqual(["default"]);
        expect(fixture.state.selectedModels).toEqual([modelSelection.model]);
        expect(fixture.state.prompts[0]?.prompt).toEqual([
          { type: "text", text: expect.stringContaining("+handleRemoteCallback()") },
        ]);

        yield* fixture.closeService;
        expect(fixture.state.nativeFilesAtClose).toEqual([true]);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect("keeps generateApprovalReason isolated in a fresh ephemeral session", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        outputs: [
          '{"title":"Repair login"}',
          '{"reason":"Runs read-only git status","decision":"allow"}',
          '{"branch":"repair-login"}',
        ],
      });
      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Repair login",
      });
      expect(fixture.state.workspaces).toHaveLength(1);

      expect(
        yield* fixture.textGeneration.generateApprovalReason({
          cwd: fixture.projectDirectory,
          modelSelection,
          requestKind: "command",
          prompt: "git status",
          classifyAuto: true,
        }),
      ).toEqual({ reason: "Runs read-only git status", decision: "allow" });

      // Approval reason used its own fresh session and immediately closed + cleaned it up.
      expect(fixture.state.workspaces).toHaveLength(2);
      const [warmWorkspace, approvalWorkspace] = fixture.state.workspaces;
      const [, approvalSessionId] = fixture.state.sessionIds;
      expect(approvalWorkspace).not.toBe(warmWorkspace);
      expect(fixture.state.closed).toEqual([approvalWorkspace]);
      expect(yield* fixture.fs.exists(approvalWorkspace!)).toBe(false);
      yield* fixture.assertSessionFilesRemoved(approvalSessionId!);

      // Subsequent routine call still reuses the untouched warm session.
      expect(
        yield* fixture.textGeneration.generateBranchName({
          cwd: fixture.projectDirectory,
          message: "Repair login",
          modelSelection,
        }),
      ).toEqual({ branch: "repair-login" });
      expect(fixture.state.workspaces).toHaveLength(2);
      expect(fixture.state.promptWorkspaces).toEqual([
        warmWorkspace,
        approvalWorkspace,
        warmWorkspace,
      ]);

      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("recycles the warm session when model or thinking level changes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        outputs: [
          '{"title":"First"}',
          '{"title":"Second"}',
          '{"title":"Third"}',
          '{"title":"Fourth"}',
        ],
      });

      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.workspaces).toHaveLength(1);
      const firstWorkspace = fixture.state.workspaces[0]!;
      const firstSessionId = fixture.state.sessionIds[0]!;

      // Switching thinking level recycles the previous warm session and deletes its files.
      yield* fixture.textGeneration.generateThreadTitle({
        ...fixture.titleInput,
        modelSelection: {
          ...modelSelection,
          options: [{ id: "thinking_level", value: "low" }],
        },
      });
      expect(fixture.state.workspaces).toHaveLength(2);
      expect(fixture.state.closed).toEqual([firstWorkspace]);
      expect(yield* fixture.fs.exists(firstWorkspace)).toBe(false);
      yield* fixture.assertSessionFilesRemoved(firstSessionId);
      const secondWorkspace = fixture.state.workspaces[1]!;
      const secondSessionId = fixture.state.sessionIds[1]!;

      // Same model + thinking level reuses the new warm session.
      yield* fixture.textGeneration.generateThreadTitle({
        ...fixture.titleInput,
        modelSelection: {
          ...modelSelection,
          options: [{ id: "thinking_level", value: "low" }],
        },
      });
      expect(fixture.state.workspaces).toHaveLength(2);
      expect(fixture.state.closed).toEqual([firstWorkspace]);

      // Switching model recycles the warm session again.
      yield* fixture.textGeneration.generateThreadTitle({
        ...fixture.titleInput,
        modelSelection: { ...modelSelection, model: "gemini-native-default" },
      });
      expect(fixture.state.workspaces).toHaveLength(3);
      expect(fixture.state.closed).toEqual([firstWorkspace, secondWorkspace]);
      yield* fixture.assertSessionFilesRemoved(secondSessionId);
      expect(fixture.state.promptThinkingLevels).toEqual(["high", "low", "low", "high"]);

      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("interrupts an ephemeral generateApprovalReason call while startup is pending", () =>
    Effect.gen(function* () {
      const startEntered = yield* Deferred.make<void>();
      const fixture = yield* makeFixture({
        onStart: Deferred.succeed(startEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const child = yield* fixture.textGeneration
        .generateApprovalReason({
          cwd: fixture.projectDirectory,
          modelSelection,
          requestKind: "command",
          prompt: "git status",
          classifyAuto: true,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(startEntered);
      yield* Fiber.interrupt(child);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("recycles the warm session at the request cap and cumulative character cap", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        outputs: [
          ...Array.from({ length: 16 }, (_, index) => `{"title":"Title ${index + 1}"}`),
          '{"transcription":"First large"}',
          '{"transcription":"Second large"}',
          '{"transcription":"Third small"}',
        ],
      });

      for (let index = 0; index < 15; index++) {
        yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      }
      expect(fixture.state.workspaces).toHaveLength(1);
      expect(fixture.state.closed).toEqual([]);

      // 16th request runs on session 1, then immediately retires and cleans up session 1.
      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.closed).toEqual([fixture.state.workspaces[0]]);
      yield* fixture.assertSessionFilesRemoved(fixture.state.sessionIds[0]!);

      // Large request opens session 2 (<80k chars); a second large request exceeds 80k and recycles it.
      const largePrompt = "x".repeat(45_000);
      yield* fixture.textGeneration.generateTranscriptionPostProcessing({
        cwd: fixture.projectDirectory,
        prompt: largePrompt,
        modelSelection,
      });
      expect(fixture.state.workspaces).toHaveLength(2);

      yield* fixture.textGeneration.generateTranscriptionPostProcessing({
        cwd: fixture.projectDirectory,
        prompt: largePrompt,
        modelSelection,
      });
      expect(fixture.state.workspaces).toHaveLength(3);
      expect(fixture.state.closed).toEqual(fixture.state.workspaces.slice(0, 2));
      yield* fixture.assertSessionFilesRemoved(fixture.state.sessionIds[1]!);

      // Small follow-up reuses session 3.
      yield* fixture.textGeneration.generateTranscriptionPostProcessing({
        cwd: fixture.projectDirectory,
        prompt: "short prompt",
        modelSelection,
      });
      expect(fixture.state.workspaces).toHaveLength(3);

      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("closes and cleans up the warm session after the idle TTL expires", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        outputs: ['{"title":"First"}', '{"title":"Second"}', '{"title":"Third"}'],
      });

      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.workspaces).toHaveLength(1);
      expect(fixture.state.closed).toEqual([]);

      // Reuse before 4 minutes resets the idle timer.
      yield* TestClock.adjust("3 minutes");
      expect(fixture.state.closed).toEqual([]);
      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.workspaces).toHaveLength(1);

      yield* TestClock.adjust("3 minutes");
      expect(fixture.state.closed).toEqual([]);

      // At 4 minutes idle since the last turn, the warm session closes and cleans up.
      yield* TestClock.adjust("1 minute");
      yield* fixture.awaitSessionEnd;
      yield* fixture.assertCleaned;

      // Next call opens a fresh warm session.
      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.workspaces).toHaveLength(2);

      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("falls back to an ephemeral session for concurrent calls without stalling", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const fixture = yield* makeFixture({
        prompt: ({ emit, turnIndex }) =>
          Effect.gen(function* () {
            if (turnIndex === 0) {
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(releaseFirst);
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: '{"title":"First"}' },
              });
              return { stopReason: "end_turn" };
            }
            yield* emit({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: turnIndex === 1 ? '{"branch":"concurrent-branch"}' : '{"title":"Third"}',
              },
            });
            return { stopReason: "end_turn" };
          }),
      });

      const first = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstStarted);

      // Concurrent call runs immediately on an ephemeral session and cleans it up.
      expect(
        yield* fixture.textGeneration.generateBranchName({
          cwd: fixture.projectDirectory,
          message: "Concurrent branch",
          modelSelection,
        }),
      ).toEqual({ branch: "concurrent-branch" });
      expect(fixture.state.workspaces).toHaveLength(2);
      const [warmWorkspace, ephemeralWorkspace] = fixture.state.workspaces;
      expect(fixture.state.closed).toEqual([ephemeralWorkspace]);
      yield* fixture.assertSessionFilesRemoved(fixture.state.sessionIds[1]!);

      yield* Deferred.succeed(releaseFirst, undefined);
      expect(yield* Fiber.join(first)).toEqual({ title: "First" });

      // Next call reuses the warm session from call 1.
      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Third",
      });
      expect(fixture.state.workspaces).toHaveLength(2);
      expect(fixture.state.promptWorkspaces).toEqual([
        warmWorkspace,
        ephemeralWorkspace,
        warmWorkspace,
      ]);

      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("closes the warm session immediately if an unexpected file is written on reuse", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture({
        prompt: ({ emit, cwd, turnIndex }) =>
          Effect.gen(function* () {
            if (turnIndex === 1) {
              yield* fs.writeFileString(path.join(cwd, "leaked.txt"), "nope").pipe(Effect.orDie);
            }
            yield* emit({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: '{"title":"Repair login"}' },
            });
            return { stopReason: "end_turn" };
          }),
      });

      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Repair login",
      });
      expect(fixture.state.closed).toEqual([]);

      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("wrote files");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("stops and cleans up idle and in-flight warm sessions on withProcess stop", () =>
    Effect.gen(function* () {
      const secondStarted = yield* Deferred.make<void>();
      const fixture = yield* makeFixture({
        prompt: ({ emit, turnIndex }) =>
          Effect.gen(function* () {
            if (turnIndex === 2) {
              yield* Deferred.succeed(secondStarted, undefined);
              return yield* Effect.never;
            }
            yield* emit({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: '{"title":"Repair login"}' },
            });
            return { stopReason: "end_turn" };
          }),
      });

      // Idle warm session is closed and cleaned up when withProcess stop runs (e.g. sign-out).
      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.closed).toEqual([]);
      yield* fixture.stopProcesses;
      yield* fixture.assertCleaned;

      // Subsequent call opens a new warm session.
      yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
      expect(fixture.state.workspaces).toHaveLength(2);

      // In-flight warm turn is cancelled and cleaned up when withProcess stop runs.
      const inFlight = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(secondStarted);
      yield* fixture.stopProcesses;
      const error = yield* Fiber.join(inFlight).pipe(Effect.flip);
      expect(error.detail).toContain("cancelled");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("aborts on tool_call even without a permission request", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read files" }).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("tool work");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("rejects native permission and choice requests instead of answering them", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const reply = yield* fixture.incoming.permission(
        {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "question-1", title: "Choose a title", kind: "other" },
          options: [
            { optionId: "first-native-choice", name: "Use this title", kind: "allow_once" },
            { optionId: "second-native-choice", name: "Use this title", kind: "allow_once" },
          ],
        },
        requestContext,
      );
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
      expect(error.detail).toContain("permission or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each(["file", "terminal"] as const)("denies unexpected %s requests", (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const denied = yield* kind === "file"
        ? fixture.incoming
            .readFile({ sessionId: SESSION_ID, path: "/not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit)
        : fixture.incoming
            .createTerminal({ sessionId: SESSION_ID, command: "not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit);
      expect(Exit.isFailure(denied)).toBe(true);
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(error.detail).toContain("tool or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { name: "native default", selected: undefined, expected: "high", updates: [] },
    {
      name: "catalog default",
      selected: undefined,
      expected: "low",
      updates: ["low"],
      catalogLevel: "low",
    },
    {
      name: "after switching models",
      selected: "low",
      expected: "low",
      updates: ["low"],
      initialModel: "gemini-native-default",
    },
    { name: "when not advertised", selected: "medium", expected: "high", updates: [] },
    {
      name: "when rejected",
      selected: "low",
      expected: "high",
      updates: ["low"],
      rejectThinkingUpdate: true,
    },
  ])(
    "generates a title with the thinking level $name",
    ({ selected, expected, updates, initialModel, rejectThinkingUpdate, catalogLevel }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          initialModel: initialModel ?? modelSelection.model,
          rejectThinkingUpdate: rejectThinkingUpdate === true,
          catalogLevel,
        });
        const result = yield* fixture.textGeneration.generateThreadTitle({
          ...fixture.titleInput,
          modelSelection: {
            ...modelSelection,
            model: initialModel === undefined ? ANTIGRAVITY_DEFAULT_MODEL : modelSelection.model,
            ...(selected === undefined
              ? {}
              : { options: [{ id: "thinking_level", value: selected }] }),
          },
        });
        expect(result).toEqual({ title: "Repair login" });
        expect(fixture.state.selectedModels).toEqual(
          initialModel === undefined ? [] : [modelSelection.model],
        );
        expect(fixture.state.thinkingUpdates).toEqual(updates);
        expect(fixture.state.promptThinkingLevels).toEqual([expected]);
        yield* fixture.closeService;
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each([
    {
      name: "hooks.json",
      value: '{"default":{"PreInvocation":[{"command":"do-not-run"}]}}',
      available: false,
    },
    {
      name: "mcp_config.json",
      value: '{"mcpServers":{"server":{"command":"do-not-run"}}}',
      available: false,
    },
    { name: "hooks.json", value: "{}", available: true },
  ])("checks $name before starting a helper, available=$available", ({ name, value, available }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
      yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
      yield* fixture.fs.writeFileString(fixture.path.join(configDirectory, name), value);
      expect(yield* isAntigravityTextGenerationAvailable(fixture.profileDirectory)).toBe(available);
      const result = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.exit);
      expect(Exit.isSuccess(result)).toBe(available);
      expect(fixture.state.workspaces.length).toBe(available ? 1 : 0);
      yield* fixture.closeService;
      yield* fixture.assertCleaned;
    }),
  );

  it.effect(
    "re-checks availability before reusing a warm session and closes it if unavailable",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          outputs: ['{"title":"First"}', '{"title":"Second"}'],
        });
        expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
          title: "First",
        });
        expect(fixture.state.closed).toEqual([]);

        const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
        yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
        yield* fixture.fs.writeFileString(
          fixture.path.join(configDirectory, "hooks.json"),
          '{"default":{"PreInvocation":[{"command":"do-not-run"}]}}',
        );

        const error = yield* fixture.textGeneration
          .generateThreadTitle(fixture.titleInput)
          .pipe(Effect.flip);
        expect(error.detail).toContain("unavailable");
        expect(fixture.state.prompts).toHaveLength(1);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect("closes all helper resources when stopped by caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      yield* Fiber.interrupt(child);
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("refuses unsafe native session IDs without deleting other files", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ sessionId: "../../user-session" });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("invalid text helper session ID");
      expect(fixture.state.prompts).toEqual([]);
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe("helper session");
      expect(fixture.state.closed).toEqual(fixture.state.workspaces);
    }),
  );

  it.effect("keeps native sessions whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.db`, "keep this session");
      const metadata = yield* encodeMetadata({ cwd: fixture.projectDirectory });
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.meta`, metadata);
      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: SESSION_ID,
        cwd: "different-temporary-workspace",
      });
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe(
        "keep this session",
      );
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.meta`)).toBe(metadata);
    }),
  );
});
