import { CommandId, MessageId, type ProjectId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { GitCommandError, VcsListRefsInput, VcsListRefsResult } from "@t3tools/contracts/git";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import {
  WorktreeMcpFailure,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpExecInput,
  type WorktreeMcpExecResult,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpSetupScriptStatus,
  type WorktreeMcpStatusResult,
} from "@t3tools/contracts/worktreeMcp";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { dispatchFailure, unavailable } from "./threadAccess.ts";
import {
  type AllowedForkPushTarget,
  extractGitFileFlagPaths,
  extractGitPushTarget,
  extractGitSubcommand,
  isMutatingGitStackSubcommand,
  isMutatingGitSubcommand,
  parseRemoteRepositoryKey,
  parseSafeMergeDriverConfig,
  requiresPullRequestCapabilityForStack,
  resolvePushRefspecDestination,
  validateGitExecArgs,
  validateGitStackArgs,
} from "./worktreeGitExec.ts";

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
      activeRunId: RunId | null,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
    readonly listRefs: (
      input: Omit<VcsListRefsInput, "cwd"> & {
        readonly worktreePath: string | null;
        readonly workspaceRoot: string;
      },
    ) => Effect.Effect<VcsListRefsResult, GitCommandError | PlatformError.PlatformError>;
    readonly gitExec: (
      scope: McpInvocationScope,
      input: WorktreeMcpExecInput,
    ) => Effect.Effect<WorktreeMcpExecResult, WorktreeMcpFailure>;
    readonly gitStack: (
      scope: McpInvocationScope,
      input: WorktreeMcpExecInput,
    ) => Effect.Effect<WorktreeMcpExecResult, WorktreeMcpFailure>;
  }
>()("t3/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const pullRequests = Option.getOrUndefined(
    yield* Effect.serviceOption(PullRequestService.PullRequestService),
  );
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

  // Serialize handoffs per thread to avoid creating two worktrees and orphaning one.
  const handoffThreadsInFlight = new Set<string>();

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling R5 thread, so they need an agent running inside R5 Code.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoffIds = (scope: McpThreadInvocationScope) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => {
        const part = (kind: string, operation: string) =>
          [kind, "mcp", encodeURIComponent(scope.thread.providerSessionId), operation, uuid].join(
            ":",
          );
        return {
          commandId: CommandId.make(part("command", "worktree-handoff")),
          continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
        };
      }),
      Effect.orDie,
    );

  const performHandoff = Effect.fn("WorktreeMcpService.performHandoff")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpHandoffInput,
    resumeRunId: RunId | null,
  ) {
    const alreadyInWorktree = (worktreePath: string) =>
      failure(
        "already_in_worktree",
        `Thread '${scope.thread.threadId}' is already attached to worktree '${worktreePath}'.`,
      );

    const projection = yield* loadThread(scope);
    if (projection.thread.worktreePath !== null) {
      return yield* alreadyInWorktree(projection.thread.worktreePath);
    }
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be handed off to a worktree.`,
      );
    }

    const project = yield* loadProject(scope, projection.thread.projectId);
    const projectCwd = project.workspaceRoot;
    // The agent asks, so its thread's modes decide what of the project's own code runs for it:
    // as they are when each piece is about to run, since the fetch in between can take a while.
    const projectCommandsNow = loadThread(scope).pipe(
      Effect.map(({ thread }) =>
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
      ),
      // A thread that cannot be read might be below Full access.
      Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
    );
    // The repository's hooks are its own code: below Full access, Git starts none of them.
    const withRepositoryHooksNow = Effect.provideServiceEffect(
      GitVcsDriver.RepositoryHooks,
      projectCommandsNow.pipe(
        Effect.map((policy): GitVcsDriver.RepositoryHooksPolicy =>
          policy === "permitted" ? { _tag: "all" } : { _tag: "none" },
        ),
      ),
    );

    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one. The agent cannot pick repositories.
    const taskPlan = yield* taskFolders
      .plan({ projectId: project.id, uncapped: true })
      .pipe(asOperationFailed("Unable to read the project's repositories"));
    yield* TaskFolders.requireSomeRepository(taskPlan).pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    );
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    // Not the full status, which scans the whole checkout.
    if (
      projectIsRepository &&
      (yield* gitWorkflow
        .repositoryRoot(projectCwd)
        .pipe(asOperationFailed("Unable to read the project's repository"))) === null
    ) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed("Unable to list branches"))
      : [];
    if (localBranchNames.includes(input.branch)) {
      const existingRef = yield* gitWorkflow
        .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
        .pipe(
          Effect.map((result) =>
            result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      const checkoutPath = existingRef?.worktreePath ?? null;
      return yield* failure(
        "invalid_request",
        `Branch '${input.branch}' already exists${
          checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
        }. Choose a different branch name, or delete the existing branch${
          checkoutPath === null ? "" : " and its worktree"
        } first.`,
      );
    }

    // Task folders can flatten temporary names or let the project's layout choose the checkout.
    if (
      taskPlan === null ||
      (!taskPlan.laysOutFolder && !isTemporaryWorktreeBranch(input.branch))
    ) {
      const conflict = localBranchNames.find(
        (name) => name.startsWith(`${input.branch}/`) || input.branch.startsWith(`${name}/`),
      );
      if (conflict !== undefined) {
        return yield* failure(
          "invalid_request",
          `Branch '${input.branch}' conflicts with existing branch '${conflict}'. Choose a different branch name.`,
        );
      }
    }

    let baseRef = input.baseRef;
    if (baseRef === undefined && !projectIsRepository) {
      // Each repository starts from its own default branch.
      baseRef = "HEAD";
    } else if (baseRef === undefined) {
      const currentBranch = yield* gitWorkflow
        .currentBranch(projectCwd)
        .pipe(asOperationFailed("Unable to read the current branch"));
      if (currentBranch === null) {
        return yield* failure(
          "invalid_request",
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = currentBranch;
    }

    const startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(project.id));

    let worktreeBaseRef = baseRef;
    let baseRefName = baseRef;
    let startedFromOrigin = false;
    // Set when a repository the project only contains could not get its worktree.
    let leftOutDetail: string | undefined;
    let preparedCheckout: GitVcsDriver.CreateWorktreeOptions["preparedCheckout"];
    if (startFromOrigin && projectIsRepository) {
      if (taskPlan === null) {
        preparedCheckout = yield* gitWorkflow
          .prepareWorktreeCheckout(projectCwd, baseRef)
          .pipe(withRepositoryHooksNow);
      }
      const resolvedRemoteBase = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(
          withRepositoryHooksNow,
          asOperationFailed(`Unable to fetch the remote base of '${baseRef}'`),
        );
      if (resolvedRemoteBase !== null) {
        worktreeBaseRef = resolvedRemoteBase.commitSha;
        baseRefName = `refs/remotes/${resolvedRemoteBase.remoteRefName}`;
        startedFromOrigin = true;
      }
    }

    const ids = yield* handoffIds(scope);

    // Mask interruption after worktree creation through setup; binding can detach and interrupt the caller.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worktree = yield* restore(
          Effect.suspend(
            (): Effect.Effect<
              {
                readonly path: string;
                readonly refName: string;
                readonly taskFolder: string | null;
              },
              GitCommandError | TaskFolderError
            > =>
              taskPlan === null
                ? gitWorkflow
                    .createWorktree(
                      {
                        cwd: projectCwd,
                        refName: worktreeBaseRef,
                        newRefName: input.branch,
                        baseRefName,
                        path: null,
                      },
                      { preparedCheckout },
                    )
                    .pipe(Effect.map((created) => ({ ...created.worktree, taskFolder: null })))
                : taskFolders
                    .create({
                      plan: taskPlan,
                      branch: input.branch,
                      projectStart: { refName: worktreeBaseRef, baseRefName },
                      baseBranch: input.baseRef,
                      startFromOrigin,
                      projectCommands: projectCommandsNow,
                    })
                    .pipe(
                      Effect.map((created) => {
                        // A layout command is handed the branch name, not the fetched commit.
                        startedFromOrigin =
                          !created.laidOutByProject &&
                          (startedFromOrigin || created.repositoriesStartedFromOrigin);
                        leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                          created.skippedRepositories,
                        );
                        return {
                          path: created.taskFolder.projectPath,
                          refName: created.branch,
                          taskFolder: created.taskFolder.root,
                        };
                      }),
                    ),
          ).pipe(withRepositoryHooksNow, asOperationFailed("Unable to create the worktree")),
        );
        const worktreePath = worktree.path;

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            const detail = errorMessage(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const createdTaskFolder = worktree.taskFolder;
        const removeCreatedWorktree = Effect.suspend(
          (): Effect.Effect<unknown, GitCommandError | TaskFolderError> =>
            createdTaskFolder === null
              ? gitWorkflow
                  .removeWorktree({ cwd: projectCwd, path: worktreePath, force: true })
                  .pipe(
                    Effect.andThen(
                      Effect.suspend(() =>
                        gitWorkflow.deleteLocalBranch({
                          cwd: projectCwd,
                          refName: worktree.refName,
                          force: true,
                        }),
                      ),
                    ),
                  )
              : taskFolders.remove({
                  root: createdTaskFolder,
                  force: true,
                  forget: true,
                  projectCommands: projectCommandsNow,
                  deleteBranch: worktree.refName,
                }),
        ).pipe(withRepositoryHooksNow, Effect.ignoreCause({ log: true }));

        const recheckAndBind = Effect.gen(function* () {
          // A concurrent UI binding may have landed during git work; do not orphan a second worktree.
          const recheck = yield* loadThread(scope);
          if (recheck.thread.worktreePath !== null) {
            return yield* alreadyInWorktree(recheck.thread.worktreePath);
          }
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              `Thread '${scope.thread.threadId}' was archived while the worktree was being created; the handoff was rolled back.`,
            );
          }
          return yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              branch: worktree.refName,
              worktreePath,
              expectedWorktreePath: null,
              // Binding detaches the session and ends the caller; a later send could lose the race.
              ...(resumeRunId === null
                ? {}
                : { continuation: { messageId: ids.continuationMessageId, resumeRunId } }),
            })
            .pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.failCause(cause as Cause.Cause<never>);
                }
                const error = Cause.findErrorOption(cause);
                const reason = Option.isSome(error)
                  ? dispatchFailure(error.value).message
                  : unavailable().message;
                return Effect.fail(
                  failure(
                    "operation_failed",
                    `Unable to re-point the thread at the worktree: ${reason}`,
                  ),
                );
              }),
            );
        }).pipe(
          // Do not remove on interruption alone; the thread binding may already have committed.
          Effect.onError((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : removeCreatedWorktree,
          ),
        );

        const bound = yield* recheckAndBind;
        const continuationRun = bound.storedEvents.find(
          ({ event }) =>
            event.type === "run.created" &&
            event.payload.userMessageId === ids.continuationMessageId,
        )?.event;
        const continuation: WorktreeMcpContinuationStatus =
          continuationRun?.type === "run.created"
            ? {
                status: "scheduled",
                delivery: continuationRun.payload.status === "queued" ? "queued" : "started",
              }
            : { status: "skipped" };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const setupPermission = input.runSetupScript === false ? null : yield* projectCommandsNow;
        if (setupPermission === "permitted") {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              canWriteCommand: projectCommandsNow.pipe(
                Effect.map((policy) => policy === "permitted"),
              ),
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : result.status === "skipped-for-link"
                    ? { status: "skipped" }
                    : { status: "no-script" },
              ),
              reportFailed("worktree handoff setup script failed"),
            );
        }

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: worktree.refName,
          baseRef,
          startedFromOrigin,
          setupScript,
          continuation,
          note: `${
            continuation.status === "scheduled"
              ? "Handoff recorded. Changing the workspace ends this provider turn. The follow-up runs in the worktree and picks up the conversation. The worktree stays after the thread is deleted."
              : "Handoff recorded. The next message runs in the worktree. The worktree stays after the thread is deleted."
          }${
            setupPermission === "agent-below-full-access"
              ? " Project setup scripts do not run for a handoff from a thread below Full access."
              : ""
          }${leftOutDetail === undefined ? "" : ` ${leftOutDetail}`}`,
        };
        return result;
      }),
    );
  }, Effect.scoped);

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input, activeRunId) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      // Acquire and register cleanup atomically so cancellation cannot strand the guard until restart.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (handoffThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "handoff_in_progress",
                `A worktree handoff is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          handoffThreadsInFlight.add(scope.thread.threadId);
          return restore(performHandoff(scope, input, activeRunId)).pipe(
            Effect.ensuring(
              Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId)),
            ),
          );
        }),
      );
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(project.id);
      const { worktreePath, branch: recordedBranch } = projection.thread;
      // The record follows HEAD only while a client watches it or at turn end; ask Git instead.
      const checkedOutBranch =
        worktreePath === null
          ? null
          : yield* gitWorkflow.currentBranch(worktreePath).pipe(Effect.orElseSucceed(() => null));
      if (
        worktreePath !== null &&
        checkedOutBranch !== null &&
        checkedOutBranch !== recordedBranch
      ) {
        // Publishing the branch lets WorktreeBranchSync update every thread on this worktree.
        yield* vcsStatusBroadcaster.refreshAfterCheckout(worktreePath);
      }

      const result: WorktreeMcpStatusResult = {
        attached: worktreePath !== null,
        worktreePath,
        branch: checkedOutBranch ?? recordedBranch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
      };
      return result;
    },
  );

  const listRefs: WorktreeMcpService["Service"]["listRefs"] = Effect.fn(
    "WorktreeMcpService.listRefs",
  )(function* ({ worktreePath, workspaceRoot, ...refs }) {
    // Storage cleanup removes a worktree but keeps its path on the thread; leftovers can keep the folder.
    if (
      worktreePath !== null &&
      worktreePath !== workspaceRoot &&
      (yield* fileSystem.exists(worktreePath))
    ) {
      const worktreeRefs = yield* gitWorkflow.listRefs({ ...refs, cwd: worktreePath });
      if (worktreeRefs.isRepo) {
        return worktreeRefs;
      }
    }
    return yield* gitWorkflow.listRefs({ ...refs, cwd: workspaceRoot });
  });

  const isWithinCheckout = (candidate: string, root: string): boolean => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const resolveCheckoutContext = Effect.fn("WorktreeMcpService.resolveCheckoutContext")(function* (
    scope: McpThreadInvocationScope,
    requestedCwd?: string | undefined,
  ) {
    const projection = yield* loadThread(scope);
    const project = yield* loadProject(scope, projection.thread.projectId);
    const { worktreePath } = projection.thread;
    const baseCwd =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))
        ? worktreePath
        : project.workspaceRoot;
    const resolvedBase = yield* fileSystem
      .realPath(baseCwd)
      .pipe(Effect.orElseSucceed(() => path.resolve(baseCwd)));
    if (requestedCwd === undefined) {
      return { cwd: resolvedBase, resolvedBase, thread: projection.thread };
    }
    const candidateTarget = path.resolve(resolvedBase, requestedCwd);
    const resolvedTarget = yield* fileSystem
      .realPath(candidateTarget)
      .pipe(
        Effect.mapError(() =>
          failure(
            "invalid_request",
            `Requested cwd '${requestedCwd}' does not exist inside this thread's checkout.`,
          ),
        ),
      );
    if (!isWithinCheckout(resolvedTarget, resolvedBase)) {
      return yield* failure(
        "invalid_request",
        `Requested cwd '${requestedCwd}' is outside this thread's checkout ('${resolvedBase}').`,
      );
    }
    return { cwd: resolvedTarget, resolvedBase, thread: projection.thread };
  });

  const buildSafeGitEnv = (
    extra: Record<string, string>,
    allowHooks: boolean,
    options?: { readonly skipLfsLockVerification?: boolean },
  ): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    delete env.GIT_EXTERNAL_DIFF;
    const existingCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
    let count = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
    const appendConfig = (key: string, value: string) => {
      env[`GIT_CONFIG_KEY_${count}`] = key;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count++;
    };
    appendConfig("protocol.ext.allow", "never");
    if (!allowHooks) {
      appendConfig("core.hooksPath", "/dev/null");
    }
    if (options?.skipLfsLockVerification === true) {
      env.GIT_LFS_SKIP_LOCK_VERIFICATION = "1";
      appendConfig("lfs.locksverify", "false");
    }
    env.GIT_CONFIG_COUNT = String(count);
    return env;
  };

  const readGitOutputLines = (cwd: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args,
        cwd,
        env: buildSafeGitEnv({ GIT_TERMINAL_PROMPT: "0" }, false),
        timeout: "10 seconds",
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) =>
          result.code === 0 && !result.timedOut
            ? result.stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line.length > 0)
            : [],
        ),
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );

  const readGitSafetyContext = Effect.fn("WorktreeMcpService.readGitSafetyContext")(function* (
    cwd: string,
    includePushContext: boolean,
  ) {
    const [currentBranch, remotes, remoteHeads, upstreamLines, localTagLines, remoteVerboseLines] =
      yield* Effect.all([
        gitWorkflow.currentBranch(cwd).pipe(Effect.orElseSucceed(() => null)),
        readGitOutputLines(cwd, ["remote"]),
        readGitOutputLines(cwd, [
          "for-each-ref",
          "--format=%(symref:short)",
          "refs/remotes/*/HEAD",
        ]),
        readGitOutputLines(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
        includePushContext
          ? readGitOutputLines(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/tags"])
          : Effect.succeed([] as ReadonlyArray<string>),
        includePushContext
          ? readGitOutputLines(cwd, ["remote", "-v"])
          : Effect.succeed([] as ReadonlyArray<string>),
      ]);
    const configuredRemotes = new Set(remotes);
    const remoteKeysByName = new Map<string, string>();
    for (const line of remoteVerboseLines) {
      const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line);
      if (match === null) continue;
      const [, name, url, kind] = match;
      const key = parseRemoteRepositoryKey(url!);
      if (key !== null && (kind === "push" || !remoteKeysByName.has(name!))) {
        remoteKeysByName.set(name!, key);
      }
    }
    const [branchPushRemoteLines, branchRemoteLines] =
      includePushContext && currentBranch !== null
        ? yield* Effect.all([
            readGitOutputLines(cwd, ["config", "--get", `branch.${currentBranch}.pushRemote`]),
            readGitOutputLines(cwd, ["config", "--get", `branch.${currentBranch}.remote`]),
          ])
        : [[], []];
    const stripRemotePrefix = (ref: string): string => {
      const slash = ref.indexOf("/");
      return slash > 0 && configuredRemotes.has(ref.slice(0, slash)) ? ref.slice(slash + 1) : ref;
    };
    const protectedBranches = new Set<string>(["main", "master"]);
    for (const head of remoteHeads) {
      const branch = stripRemotePrefix(head);
      if (branch.length > 0) protectedBranches.add(branch);
    }
    const rawUpstream = upstreamLines[0];
    const upstreamBranch = rawUpstream === undefined ? null : stripRemotePrefix(rawUpstream);
    return {
      currentBranch,
      upstreamBranch,
      configuredRemotes,
      protectedBranches,
      remoteKeysByName,
      branchPushRemote: branchPushRemoteLines[0] ?? branchRemoteLines[0] ?? null,
      ...(includePushContext ? { localTags: new Set(localTagLines) } : {}),
    };
  });

  const resolveAllowedForkPushTargets = Effect.fn(
    "WorktreeMcpService.resolveAllowedForkPushTargets",
  )(function* (
    scope: McpThreadInvocationScope,
    remoteKey: string,
    refspecs: ReadonlyArray<string>,
    currentBranch: string | null,
  ): Effect.fn.Return<ReadonlyArray<AllowedForkPushTarget>> {
    if (pullRequests === undefined) return [];
    const projection = yield* loadThread(scope).pipe(Effect.option);
    if (Option.isNone(projection)) return [];
    const { thread } = projection.value;
    const candidates = new Map<
      string,
      { readonly host: string; readonly repository: string; readonly number: number }
    >();
    const addCandidate = (candidate: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) => {
      const key = `${candidate.host.toLowerCase()}/${candidate.repository.toLowerCase()}#${candidate.number}`;
      if (!candidates.has(key)) candidates.set(key, candidate);
    };
    if (thread.branchPullRequest != null) {
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(thread.branchPullRequest.url);
      if (parsed !== null) {
        addCandidate({
          host: parsed.link.host,
          repository: parsed.link.repository,
          number: parsed.link.number,
        });
      }
    }
    const targetBranches = new Set(
      refspecs
        .map((refspec) => resolvePushRefspecDestination(refspec, currentBranch))
        .filter((branch): branch is string => branch !== null),
    );
    const linked = visibleThreadPullRequests(threadPullRequestsOf(thread)).filter(
      (link) => link.snapshot?.state !== "closed" && link.snapshot?.state !== "merged",
    );
    // Prioritize open PRs matching the pushed head branch before other linked PRs so stale links
    // cannot push the target contributor PR past the lookup cap.
    for (const link of linked) {
      if (
        link.snapshot?.headBranch === undefined ||
        targetBranches.size === 0 ||
        targetBranches.has(link.snapshot.headBranch)
      ) {
        addCandidate({ host: link.host, repository: link.repository, number: link.number });
      }
    }
    if (targetBranches.size > 0) {
      const listed = yield* pullRequests
        .list({ projectId: thread.projectId, state: "open", limit: 100, brief: true })
        .pipe(Effect.option);
      if (Option.isSome(listed)) {
        for (const entry of listed.value.entries) {
          if (targetBranches.has(entry.headBranch)) {
            addCandidate({
              host: entry.host,
              repository: entry.repository,
              number: entry.number,
            });
          }
        }
      }
    }
    for (const link of linked) {
      addCandidate({ host: link.host, repository: link.repository, number: link.number });
    }
    const allowed: Array<AllowedForkPushTarget> = [];
    for (const candidate of [...candidates.values()].slice(0, 10)) {
      const detail = yield* pullRequests
        .detail({
          projectId: thread.projectId,
          host: candidate.host,
          repository: candidate.repository,
          number: candidate.number,
        })
        .pipe(Effect.option);
      if (Option.isNone(detail)) continue;
      const pr = detail.value;
      if (
        pr.state !== "open" ||
        pr.maintainerCanModify !== true ||
        pr.headRepositoryNameWithOwner == null
      ) {
        continue;
      }
      const headRemoteKey = `${candidate.host.toLowerCase()}/${pr.headRepositoryNameWithOwner.toLowerCase()}`;
      if (headRemoteKey === remoteKey) {
        allowed.push({ remoteKey, headBranch: pr.headBranch });
      }
    }
    return allowed;
  });

  const runWorktreeCommand = Effect.fn("WorktreeMcpService.runWorktreeCommand")(function* (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly mutating: boolean;
  }): Effect.fn.Return<WorktreeMcpExecResult, WorktreeMcpFailure> {
    const result = yield* processRunner
      .run({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        env: input.env,
        timeout: `${input.timeoutMs} millis`,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 512 * 1024,
        outputMode: "truncate",
      })
      .pipe(asOperationFailed(`Failed running ${input.command}`));
    if (input.mutating) {
      yield* gitWorkflow.invalidateStatus(input.cwd);
      yield* vcsStatusBroadcaster.refreshAfterCheckout(input.cwd).pipe(Effect.ignore);
    }
    return {
      cwd: input.cwd,
      exitCode: result.code === null ? null : Number(result.code),
      timedOut: result.timedOut,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
    };
  });

  const gitExec: WorktreeMcpService["Service"]["gitExec"] = Effect.fn("WorktreeMcpService.gitExec")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const { cwd, resolvedBase, thread } = yield* resolveCheckoutContext(scope, input.cwd);
      const { subcommand, normalizedArgs } = extractGitSubcommand(input.args);
      const mutating = isMutatingGitSubcommand(subcommand);
      if (mutating && thread.interactionMode === "plan") {
        return yield* failure(
          "invalid_request",
          "Mutating `t3_git_exec` commands are blocked while this thread is in plan mode.",
        );
      }
      const safetyContext = yield* readGitSafetyContext(cwd, subcommand === "push");
      const pushTarget = extractGitPushTarget(input.args);
      const rawPushRemoteKey =
        pushTarget?.remote !== undefined && !safetyContext.configuredRemotes.has(pushTarget.remote)
          ? parseRemoteRepositoryKey(pushTarget.remote)
          : null;
      const allowedForkPushTargets =
        rawPushRemoteKey !== null && pushTarget !== null
          ? yield* resolveAllowedForkPushTargets(
              scope,
              rawPushRemoteKey,
              pushTarget.refspecs,
              safetyContext.currentBranch,
            )
          : undefined;
      const invalid = validateGitExecArgs(input.args, {
        ...safetyContext,
        ...(allowedForkPushTargets === undefined ? {} : { allowedForkPushTargets }),
      });
      if (invalid !== undefined) {
        return yield* failure("invalid_request", invalid);
      }
      for (const filePath of extractGitFileFlagPaths(input.args)) {
        const candidatePath = path.resolve(cwd, filePath);
        const resolvedPath = yield* fileSystem
          .realPath(candidatePath)
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `File path '${filePath}' for \`-F\` / \`--file\` does not exist inside this thread's checkout.`,
              ),
            ),
          );
        if (!isWithinCheckout(resolvedPath, resolvedBase)) {
          return yield* failure(
            "invalid_request",
            `File path '${filePath}' for \`-F\` / \`--file\` is outside this thread's checkout ('${resolvedBase}').`,
          );
        }
      }
      const allowHooks =
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) ===
        "permitted";
      const mergeDriver = parseSafeMergeDriverConfig(input.args);
      if (mergeDriver?.kind === "script") {
        if (!allowHooks) {
          return yield* failure(
            "invalid_request",
            "Registering a script-based `merge.<name>.driver` via `t3_git_exec` requires Full access (project commands permitted).",
          );
        }
        const toplevelLines = yield* readGitOutputLines(cwd, ["rev-parse", "--show-toplevel"]);
        if (toplevelLines[0] === undefined) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' can only be registered inside a git work tree.`,
          );
        }
        const repoRoot = yield* fileSystem
          .realPath(toplevelLines[0])
          .pipe(Effect.orElseSucceed(() => path.resolve(toplevelLines[0]!)));
        // Git executes merge.<name>.driver from the repository top-level, not the invoking cwd.
        const candidatePath = path.resolve(repoRoot, mergeDriver.scriptPath);
        if (
          !isWithinCheckout(candidatePath, resolvedBase) ||
          !isWithinCheckout(candidatePath, repoRoot)
        ) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' is outside the target git repository ('${repoRoot}').`,
          );
        }
        // Walk downward from canonical `repoRoot` so no segment (including symlinks pointing back
        // to `repoRoot` or external absolute symlink prefixes) can be repointed after registration.
        const relSegments = path.relative(repoRoot, candidatePath).split(path.sep);
        if (
          relSegments.length === 0 ||
          relSegments.some((segment) => segment === "" || segment === "." || segment === "..")
        ) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' must be a regular file inside the target git repository.`,
          );
        }
        let cursor = repoRoot;
        for (let i = 0; i < relSegments.length; i += 1) {
          cursor = path.join(cursor, relSegments[i]!);
          const info = yield* fileSystem
            .lstat(cursor)
            .pipe(
              Effect.mapError(() =>
                failure(
                  "invalid_request",
                  `Merge driver script '${mergeDriver.scriptPath}' does not exist inside the target git repository.`,
                ),
              ),
            );
          const expectedType = i < relSegments.length - 1 ? "Directory" : "File";
          if (info.type !== expectedType) {
            return yield* failure(
              "invalid_request",
              `Merge driver script '${mergeDriver.scriptPath}' must be a regular file without symlinks.`,
            );
          }
        }
        const resolvedPath = yield* fileSystem
          .realPath(candidatePath)
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `Merge driver script '${mergeDriver.scriptPath}' does not exist inside the target git repository.`,
              ),
            ),
          );
        if (
          !isWithinCheckout(resolvedPath, resolvedBase) ||
          !isWithinCheckout(resolvedPath, repoRoot)
        ) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' is outside the target git repository ('${repoRoot}').`,
          );
        }
        const repoRelPath = path.relative(repoRoot, resolvedPath).split(path.sep).join("/");
        const [tracked, statusLines] = yield* Effect.all([
          readGitOutputLines(repoRoot, ["ls-tree", "--name-only", "HEAD", "--", repoRelPath]),
          readGitOutputLines(repoRoot, ["status", "--porcelain", "--", repoRelPath]),
        ]);
        if (!tracked.includes(repoRelPath)) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' must be a tracked file committed in HEAD.`,
          );
        }
        if (statusLines.length > 0) {
          return yield* failure(
            "invalid_request",
            `Merge driver script '${mergeDriver.scriptPath}' has uncommitted local modifications and cannot be registered via \`t3_git_exec\`.`,
          );
        }
      }
      const isForkPush = (() => {
        if (pushTarget === null) return false;
        if (rawPushRemoteKey !== null) return true;
        const effectiveRemote = pushTarget.remote ?? safetyContext.branchPushRemote;
        if (effectiveRemote === null || effectiveRemote === undefined) return false;
        if (!safetyContext.configuredRemotes.has(effectiveRemote)) {
          return parseRemoteRepositoryKey(effectiveRemote) !== null;
        }
        if (effectiveRemote === "origin" || effectiveRemote === "upstream") return false;
        const originKey = safetyContext.remoteKeysByName.get("origin");
        const targetKey = safetyContext.remoteKeysByName.get(effectiveRemote);
        return targetKey !== undefined && targetKey !== originKey;
      })();
      return yield* runWorktreeCommand({
        command: "git",
        args: normalizedArgs,
        cwd,
        env: buildSafeGitEnv(
          {
            GIT_TERMINAL_PROMPT: "0",
            GIT_EDITOR: "true",
          },
          allowHooks,
          isForkPush ? { skipLfsLockVerification: true } : undefined,
        ),
        timeoutMs: input.timeoutMs ?? 120_000,
        mutating,
      });
    },
  );

  const gitStack: WorktreeMcpService["Service"]["gitStack"] = Effect.fn(
    "WorktreeMcpService.gitStack",
  )(function* (callerScope, input) {
    yield* requireCapability(callerScope);
    const scope = yield* requireThreadScope(callerScope);
    const invalid = validateGitStackArgs(input.args);
    if (invalid !== undefined) {
      return yield* failure("invalid_request", invalid);
    }
    if (
      requiresPullRequestCapabilityForStack(input.args) &&
      !callerScope.capabilities.has("pull-requests")
    ) {
      return yield* failure(
        "capability_denied",
        "This MCP credential does not grant pull-request capabilities required for remote `gh stack` mutations.",
      );
    }
    const { cwd, thread } = yield* resolveCheckoutContext(scope, input.cwd);
    const mutating = isMutatingGitStackSubcommand(input.args);
    if (mutating && thread.interactionMode === "plan") {
      return yield* failure(
        "invalid_request",
        "Mutating `t3_git_stack` commands are blocked while this thread is in plan mode.",
      );
    }
    const allowHooks =
      TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) ===
      "permitted";
    return yield* runWorktreeCommand({
      command: "gh",
      args: ["stack", ...input.args],
      cwd,
      env: buildSafeGitEnv(
        {
          GH_PROMPT_DISABLED: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_EDITOR: "true",
          NO_COLOR: "1",
        },
        allowHooks,
      ),
      timeoutMs: input.timeoutMs ?? 120_000,
      mutating,
    });
  });

  return WorktreeMcpService.of({ handoff, status, listRefs, gitExec, gitStack });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | ProcessRunner.ProcessRunner
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
> = Layer.effect(WorktreeMcpService, make);
