import { TextGenerationError } from "@t3tools/contracts/git";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { type AcpError, AcpRequestError } from "effect-acp/errors";

import {
  applyAntigravityAcpModelSelection,
  applyAntigravityThinkingLevel,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  isAntigravitySignInRequiredError,
} from "../provider/antigravityAuthSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

import { isAntigravityTextGenerationAvailable } from "../provider/acp/AntigravityConfig.ts";
export { isAntigravityTextGenerationAvailable };

const ANTIGRAVITY_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 128_000;
const WARM_SESSION_MAX_REQUESTS = 16;
const WARM_SESSION_MAX_CHARS = 80_000;
const WARM_SESSION_IDLE_TTL = Duration.minutes(4);
const isTextGenerationError = Schema.is(TextGenerationError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

// Fail-closed allowlist: security-sensitive operations (notably generateApprovalReason)
// always run in a fresh, isolated ephemeral session.
const WARM_REUSE_OPERATIONS: ReadonlySet<TextGenerationOperations.Operation> = new Set([
  "generateThreadTitle",
  "generateBranchName",
  "generateCommitMessage",
  "generatePrContent",
  "generateThreadSettlementDecision",
  "generateTranscriptionPostProcessing",
  "generatePromptSuggestion",
]);

type AntigravityTextRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityTextGenerationOptions {
  readonly profileDirectory: string;
  /** Real profile root owning `antigravity-acp` when `profileDirectory` symlinks it. */
  readonly sessionFilesProfileDirectory?: string;
  readonly defaultModel?: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly makeRuntime: (
    cwd: string,
  ) => Effect.Effect<AntigravityTextRuntime, AcpError | ProviderSetupError, Scope.Scope>;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

interface ActiveTurn {
  readonly operation: TextGenerationOperations.Operation;
  readonly output: Ref.Ref<string>;
  readonly rejected: Deferred.Deferred<never, TextGenerationError>;
  readonly settled: Deferred.Deferred<void>;
}

interface ManagedSession {
  readonly key: string | undefined;
  readonly cwd: string;
  readonly runtime: AntigravityTextRuntime;
  readonly activeTurnRef: Ref.Ref<ActiveTurn | undefined>;
  readonly close: Effect.Effect<void>;
  requests: number;
  chars: number;
  busy: boolean;
  closed: boolean;
  idleTimer: Fiber.Fiber<void, never> | undefined;
}

function buildPromptText(prompt: string, reused: boolean): string {
  return [
    reused
      ? "Ignore earlier turns in this session. Use only the input below. Do not use tools, read or write files, run commands, or ask questions."
      : "Use only the input below. Do not use tools, read or write files, run commands, or ask questions.",
    "Return only the requested JSON object.",
    "",
    prompt,
  ].join("\n");
}

function warmSessionKey(input: {
  readonly modelSelection: ModelSelection;
  readonly defaultModel: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
}): string {
  const effectiveModel =
    input.modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL
      ? (input.defaultModel ?? ANTIGRAVITY_DEFAULT_MODEL)
      : input.modelSelection.model;
  const requestedOptions = [...(input.modelSelection.options ?? [])]
    .map((option) => [option.id, option.value] as const)
    .toSorted(([left], [right]) => left.localeCompare(right));
  const relevantModels =
    effectiveModel === ANTIGRAVITY_DEFAULT_MODEL
      ? input.models
      : input.models.filter((entry) => entry.slug === effectiveModel);
  const reasoningDefaults = relevantModels.map((entry) => [
    entry.slug,
    (entry.capabilities?.optionDescriptors ?? [])
      .filter((descriptor) => descriptor.role === "reasoning")
      .map(
        (descriptor) => [descriptor.id, getProviderOptionCurrentValue(descriptor) ?? null] as const,
      )
      .toSorted(([left], [right]) => left.localeCompare(right)),
  ]);
  return JSON.stringify([effectiveModel, requestedOptions, reasoningDefaults]);
}

export const makeAntigravityTextGeneration = Effect.fn("makeAntigravityTextGeneration")(function* (
  options: AntigravityTextGenerationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;

  const activeSessions = new Set<Effect.Effect<void>>();
  let warmSession: ManagedSession | undefined;
  let openingWarm = false;
  let serviceClosed = false;

  const hasOnlyRuntimeDirectories = Effect.fn(
    "AntigravityTextGeneration.hasOnlyRuntimeDirectories",
  )(function* (cwd: string) {
    const root = yield* fs.realPath(cwd);
    // ACP creates these empty skill directories before the first prompt.
    const allowed = new Set([
      path.join(root, ".agents"),
      path.join(root, ".agents", "skills"),
      path.join(root, ".gemini"),
      path.join(root, ".gemini", "skills"),
    ]);
    const directories = [root];
    for (const directory of directories) {
      for (const name of yield* fs.readDirectory(directory)) {
        const entry = path.join(directory, name);
        if (
          !allowed.has(entry) ||
          (yield* fs.realPath(entry)) !== entry ||
          (yield* fs.stat(entry)).type !== "Directory"
        ) {
          return false;
        }
        directories.push(entry);
      }
    }
    return true;
  });

  const available = isAntigravityTextGenerationAvailable(options.profileDirectory).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const retireWarmSession = Effect.suspend(() => {
    const current = warmSession;
    if (current === undefined) {
      return Effect.void;
    }
    warmSession = undefined;
    // Busy sessions close as soon as their active turn exits since warmSession !== session.
    return current.busy ? Effect.void : current.close;
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.suspend(() => {
      serviceClosed = true;
      warmSession = undefined;
      openingWarm = false;
      return Effect.forEach(Array.from(activeSessions), (close) => close, {
        discard: true,
        concurrency: "unbounded",
      });
    }),
  );

  const scheduleIdleClose = Effect.fn("AntigravityTextGeneration.scheduleIdleClose")(function* (
    session: ManagedSession,
  ) {
    const existing = session.idleTimer;
    session.idleTimer = undefined;
    if (existing !== undefined) {
      yield* Fiber.interrupt(existing);
    }
    if (session.closed || serviceClosed || warmSession !== session) {
      return;
    }
    session.idleTimer = yield* Effect.sleep(WARM_SESSION_IDLE_TTL).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          session.idleTimer = undefined;
          if (session.busy || session.closed) {
            return Effect.void;
          }
          return session.close;
        }),
      ),
      Effect.interruptible,
      Effect.forkIn(serviceScope),
    );
  });

  const openSession = Effect.fn("AntigravityTextGeneration.openSession")(function* (input: {
    readonly key: string | undefined;
    readonly operation: TextGenerationOperations.Operation;
    readonly modelSelection: ModelSelection;
    readonly defaultModel: string | undefined;
    readonly models: ReadonlyArray<ServerProviderModel>;
    readonly onOpened?: (session: ManagedSession) => void;
  }) {
    const { operation } = input;
    if (serviceClosed) {
      return yield* new TextGenerationError({
        operation,
        detail: "Antigravity text generation was cancelled.",
      });
    }

    const sessionScope = yield* Scope.make();
    const activeTurnRef = yield* Ref.make<ActiveTurn | undefined>(undefined);
    const closeDone = yield* Deferred.make<void>();
    const startupRejected = yield* Deferred.make<never, TextGenerationError>();
    let closing = false;
    let starting = true;
    let managed: ManagedSession | undefined;

    const closeSession: Effect.Effect<void> = Effect.uninterruptible(
      Effect.suspend(() => {
        if (closing) {
          return Deferred.await(closeDone);
        }
        // Detach synchronously before any yield so acquire cannot hand out a closing session.
        closing = true;
        if (managed !== undefined) {
          managed.closed = true;
          if (warmSession === managed) {
            warmSession = undefined;
          }
        }
        return Effect.gen(function* () {
          const timer = managed?.idleTimer;
          if (managed !== undefined) {
            managed.idleTimer = undefined;
          }
          if (timer !== undefined) {
            yield* Fiber.interrupt(timer);
          }
          const activeTurn = yield* Ref.get(activeTurnRef);
          if (activeTurn !== undefined) {
            yield* Deferred.fail(
              activeTurn.rejected,
              new TextGenerationError({
                operation: activeTurn.operation,
                detail: "Antigravity text generation was cancelled.",
              }),
            ).pipe(Effect.ignore);
            // Allow the in-flight prompt's onInterrupt handler to cancel before closing runtime.
            yield* Deferred.await(activeTurn.settled).pipe(
              Effect.timeoutOption(2_500),
              Effect.ignore,
            );
          }
          yield* Scope.close(sessionScope, Exit.void);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeSessions.delete(closeSession);
            }).pipe(Effect.andThen(Deferred.succeed(closeDone, undefined))),
          ),
        );
      }),
    );

    activeSessions.add(closeSession);

    const closeIdleInBackground = Effect.suspend(() => {
      if (managed !== undefined) {
        managed.closed = true;
        if (warmSession === managed) {
          warmSession = undefined;
        }
      }
      return closeSession.pipe(Effect.forkIn(serviceScope), Effect.asVoid);
    });

    const reject = Effect.fn("AntigravityTextGeneration.reject")(function* (
      detail: string,
      cause?: unknown,
    ) {
      const activeTurn = yield* Ref.get(activeTurnRef);
      if (activeTurn !== undefined) {
        yield* Deferred.fail(
          activeTurn.rejected,
          new TextGenerationError({
            operation: activeTurn.operation,
            detail,
            ...(cause === undefined ? {} : { cause }),
          }),
        ).pipe(Effect.ignore);
        return;
      }
      if (starting) {
        yield* Deferred.fail(
          startupRejected,
          new TextGenerationError({
            operation,
            detail,
            ...(cause === undefined ? {} : { cause }),
          }),
        ).pipe(Effect.ignore);
        return;
      }
      yield* closeIdleInBackground;
    });

    const rejectToolRequest = () =>
      reject("Antigravity text generation requested a tool or user input.").pipe(
        Effect.andThen(
          Effect.fail(
            new AcpRequestError({
              code: -32601,
              errorMessage: "Tools and user input are disabled for text generation.",
            }),
          ),
        ),
      );

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const started = yield* restore(
          options
            .withProcess(
              closeSession,
              Effect.gen(function* () {
                // Finalizer order in sessionScope is LIFO:
                // 1) runtime closes first (while native files & cwd still exist),
                // 2) removeAntigravitySessionFiles cleans up conversations/ and brain/,
                // 3) makeTempDirectoryScoped removes cwd last.
                const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-" });
                let sessionId: string | undefined;
                yield* Effect.addFinalizer(() =>
                  removeAntigravitySessionFiles({
                    profileDirectory:
                      options.sessionFilesProfileDirectory ?? options.profileDirectory,
                    sessionId,
                    cwd,
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
                );

                const runtime = yield* options.makeRuntime(cwd);
                yield* runtime.getEvents().pipe(
                  Stream.runForEach((event) => {
                    if (event._tag === "EventStreamBarrier") {
                      return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
                    }
                    if (event._tag === "ConnectionTerminated") {
                      return reject(
                        isAntigravitySignInRequiredError(event.error)
                          ? ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE
                          : "Antigravity text generation failed.",
                        event.error,
                      );
                    }
                    return Effect.void;
                  }),
                  Effect.forkScoped,
                );

                yield* runtime.handleRequestPermission(() =>
                  reject(
                    "Antigravity text generation requested a tool permission or user input.",
                  ).pipe(Effect.as({ outcome: { outcome: "cancelled" as const } })),
                );
                yield* runtime.handleElicitation(() =>
                  reject("Antigravity text generation requested user input.").pipe(
                    Effect.as({ action: "decline" as const }),
                  ),
                );
                yield* runtime.handleReadTextFile(rejectToolRequest);
                yield* runtime.handleWriteTextFile(rejectToolRequest);
                yield* runtime.handleCreateTerminal(rejectToolRequest);
                yield* runtime.handleTerminalOutput(rejectToolRequest);
                yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
                yield* runtime.handleTerminalKill(rejectToolRequest);
                yield* runtime.handleTerminalRelease(rejectToolRequest);
                yield* runtime.handleUnknownExtRequest(rejectToolRequest);
                yield* runtime.handleSessionUpdate((notification) =>
                  Effect.gen(function* () {
                    const update = notification.update;
                    if (
                      update.sessionUpdate === "tool_call" ||
                      update.sessionUpdate === "tool_call_update"
                    ) {
                      return yield* reject(
                        "Antigravity attempted tool work during text generation.",
                      );
                    }
                    if (
                      notification.sessionId !== sessionId ||
                      update.sessionUpdate !== "agent_message_chunk" ||
                      update.content.type !== "text"
                    ) {
                      return;
                    }
                    const activeTurn = yield* Ref.get(activeTurnRef);
                    if (activeTurn === undefined) {
                      return yield* closeIdleInBackground;
                    }
                    const text = update.content.text;
                    const exceeded = yield* Ref.modify(activeTurn.output, (current) =>
                      current.length + text.length > MAX_OUTPUT_CHARS
                        ? [true, current]
                        : [false, current + text],
                    );
                    if (exceeded) {
                      return yield* reject(
                        "Antigravity text generation exceeded the output limit.",
                      );
                    }
                  }),
                );

                return yield* Effect.gen(function* () {
                  const session = yield* runtime.start();
                  sessionId = session.sessionId;
                  if (!isNativeSessionId(sessionId)) {
                    return yield* new TextGenerationError({
                      operation,
                      detail: "Antigravity returned an invalid text helper session ID.",
                    });
                  }
                  yield* runtime.setMode("default");
                  const appliedModel = yield* applyAntigravityAcpModelSelection({
                    runtime,
                    model: input.modelSelection.model,
                    defaultModel: input.defaultModel,
                    mapError: (cause) =>
                      new TextGenerationError({
                        operation,
                        detail: "Could not select the Antigravity model for text generation.",
                        cause,
                      }),
                  });
                  yield* applyAntigravityThinkingLevel({
                    runtime,
                    modelSelection: input.modelSelection,
                    appliedModel,
                    models: input.models,
                  });
                  return { cwd, runtime };
                }).pipe(Effect.raceFirst(Deferred.await(startupRejected)));
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, sessionScope)),
        ).pipe(Effect.onError(() => closeSession));

        starting = false;
        managed = {
          key: input.key,
          cwd: started.cwd,
          runtime: started.runtime,
          activeTurnRef,
          close: closeSession,
          requests: 0,
          chars: 0,
          busy: true,
          closed: closing,
          idleTimer: undefined,
        };
        if (closing || serviceClosed) {
          yield* closeSession;
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity text generation was cancelled.",
          });
        }
        input.onOpened?.(managed);
        return managed;
      }),
    );
  });

  const runTurn = Effect.fn("AntigravityTextGeneration.runTurn")(function* <S extends Schema.Top>(
    session: ManagedSession,
    input: TextGenerationOperations.Request<S>,
    promptText: string,
  ) {
    const { operation } = input;
    const output = yield* Ref.make("");
    const rejected = yield* Deferred.make<never, TextGenerationError>();
    const settled = yield* Deferred.make<void>();
    const turn: ActiveTurn = { operation, output, rejected, settled };

    const rawResult = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (session.closed) {
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity text generation was cancelled.",
          });
        }
        yield* Ref.set(session.activeTurnRef, turn);
        return yield* restore(
          Effect.gen(function* () {
            const prompt = session.runtime.prompt({
              prompt: [{ type: "text", text: promptText }],
            });
            const result = yield* prompt.pipe(
              Effect.onInterrupt(() =>
                session.runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore),
              ),
              // Cold runtime startup and session-file cleanup can outlast the answer; only it is timed.
              TextGenerationOperations.timeoutResponse(input),
            );
            if (yield* Deferred.isDone(rejected)) {
              return yield* Deferred.await(rejected);
            }
            if (result.stopReason === "cancelled") {
              return yield* new TextGenerationError({
                operation,
                detail: "Antigravity text generation was cancelled.",
              });
            }
            return (yield* Ref.get(output)).trim();
          }).pipe(Effect.raceFirst(Deferred.await(rejected))),
        ).pipe(
          Effect.ensuring(
            Ref.set(session.activeTurnRef, undefined).pipe(
              Effect.andThen(Deferred.succeed(settled, undefined)),
            ),
          ),
        );
      }),
    );

    if (!(yield* hasOnlyRuntimeDirectories(session.cwd))) {
      return yield* new TextGenerationError({
        operation,
        detail: "Antigravity wrote files during text generation.",
      });
    }
    if (!rawResult) {
      return yield* new TextGenerationError({
        operation,
        detail: "Antigravity returned empty text generation output.",
      });
    }
    const decoded = yield* TextGenerationOperations.decodeJsonReply(
      input,
      "Antigravity",
      rawResult,
    );
    return { decoded, chars: promptText.length + rawResult.length };
  });

  const withCallTimeout = <A, E, R>(
    operation: TextGenerationOperations.Operation,
    effect: Effect.Effect<A, E, R>,
  ) =>
    effect.pipe(
      Effect.timeoutOption(ANTIGRAVITY_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Antigravity text generation timed out.",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const finishWarmTurn = Effect.fn("AntigravityTextGeneration.finishWarmTurn")(function* (
    session: ManagedSession,
    chars: number,
  ) {
    session.requests += 1;
    session.chars += chars;
    const retire =
      session.closed ||
      serviceClosed ||
      warmSession !== session ||
      session.requests >= WARM_SESSION_MAX_REQUESTS ||
      session.chars >= WARM_SESSION_MAX_CHARS;
    if (retire) {
      yield* session.close;
      return;
    }
    session.busy = false;
    yield* scheduleIdleClose(session);
  });

  const runEphemeral = Effect.fn("AntigravityTextGeneration.runEphemeral")(function* <
    S extends Schema.Top,
  >(
    input: TextGenerationOperations.Request<S>,
    selection: {
      readonly defaultModel: string | undefined;
      readonly models: ReadonlyArray<ServerProviderModel>;
    },
  ) {
    const promptText = buildPromptText(input.prompt, false);
    let session: ManagedSession | undefined;
    return yield* withCallTimeout(
      input.operation,
      Effect.gen(function* () {
        const opened = yield* openSession({
          key: undefined,
          operation: input.operation,
          modelSelection: input.modelSelection,
          defaultModel: selection.defaultModel,
          models: selection.models,
          onOpened: (created) => {
            session = created;
          },
        });
        const result = yield* runTurn(opened, input, promptText);
        return result.decoded;
      }),
    ).pipe(
      Effect.ensuring(Effect.suspend(() => (session === undefined ? Effect.void : session.close))),
    );
  });

  const runAntigravityJson = Effect.fn("AntigravityTextGeneration.runJson")(
    function* <S extends Schema.Top>(input: TextGenerationOperations.Request<S>) {
      const { operation } = input;
      if (!(yield* available)) {
        yield* retireWarmSession;
        return yield* new TextGenerationError({
          operation,
          detail:
            "Antigravity text generation is unavailable for profiles with global hooks or MCP configuration. Select another system model.",
        });
      }

      const defaultModel =
        input.modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL
          ? yield* options.defaultModel ?? Effect.undefined
          : undefined;
      const models = yield* options.models ?? Effect.succeed([]);

      if (!WARM_REUSE_OPERATIONS.has(operation) || serviceClosed) {
        return yield* runEphemeral(input, { defaultModel, models });
      }

      const key = warmSessionKey({
        modelSelection: input.modelSelection,
        defaultModel,
        models,
      });
      const reusedPromptText = buildPromptText(input.prompt, true);

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (serviceClosed || openingWarm || warmSession?.busy) {
            return yield* restore(runEphemeral(input, { defaultModel, models }));
          }

          if (
            warmSession !== undefined &&
            !warmSession.closed &&
            warmSession.key === key &&
            warmSession.requests < WARM_SESSION_MAX_REQUESTS &&
            warmSession.chars + reusedPromptText.length <= WARM_SESSION_MAX_CHARS
          ) {
            const session = warmSession;
            session.busy = true;
            const timer = session.idleTimer;
            session.idleTimer = undefined;
            if (timer !== undefined) {
              yield* Fiber.interrupt(timer);
            }
            return yield* restore(
              withCallTimeout(operation, runTurn(session, input, reusedPromptText)),
            ).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) ? finishWarmTurn(session, exit.value.chars) : session.close,
              ),
              Effect.map(({ decoded }) => decoded),
            );
          }

          // Open a fresh warm session; keep any displaced session open until the new one connects
          // so the shared `agy acp` process stays alive across model/thinking/char recycles.
          const recycle = warmSession;
          warmSession = undefined;
          openingWarm = true;
          const freshPromptText = buildPromptText(input.prompt, false);
          let openedSession: ManagedSession | undefined;

          return yield* restore(
            withCallTimeout(
              operation,
              Effect.gen(function* () {
                const session = yield* openSession({
                  key,
                  operation,
                  modelSelection: input.modelSelection,
                  defaultModel,
                  models,
                  onOpened: (created) => {
                    openedSession = created;
                  },
                });
                if (!serviceClosed && !session.closed) {
                  warmSession = session;
                }
                if (recycle !== undefined) {
                  yield* recycle.close;
                }
                return yield* runTurn(session, input, freshPromptText);
              }),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                openingWarm = false;
                if (recycle !== undefined && !recycle.closed) {
                  yield* recycle.close;
                }
                if (
                  Exit.isSuccess(exit) &&
                  openedSession !== undefined &&
                  warmSession === openedSession
                ) {
                  yield* finishWarmTurn(openedSession, exit.value.chars);
                } else if (openedSession !== undefined) {
                  yield* openedSession.close;
                }
              }),
            ),
            Effect.map(({ decoded }) => decoded),
          );
        }),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: input.operation,
                detail: isProviderSetupError(cause)
                  ? cause.detail
                  : isAntigravitySignInRequiredError(cause)
                    ? ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE
                    : "Antigravity text generation failed.",
                cause,
              }),
        ),
      ),
  );

  return TextGenerationOperations.fromRunner(
    "AntigravityTextGeneration",
    TextGenerationOperations.withoutInvestigation("Antigravity", runAntigravityJson),
    { timesResponse: true },
  );
});
