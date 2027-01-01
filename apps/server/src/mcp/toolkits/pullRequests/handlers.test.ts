import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ServerCommand as OrchestrationCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  PullRequestOperationError,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestListInput,
  type PullRequestRef,
  type PullRequestSubmitReviewInput,
  type PullRequestSummary,
  type PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import type * as Tool from "effect/ai/Tool";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as PushHookApprovals from "../../../git/PushHookApprovals.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { decodePngRgb, encodePngRgb } from "./assetMedia.ts";
import { PullRequestsToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  inThread = true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: inThread
    ? {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly project?: OrchestrationProjectShell;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1];
  readonly pushHookApprovals?: PushHookApprovals.PushHookApprovals["Service"];
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
}

const NO_GUIDE: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: "head-1" };

const layerBaseSupport = WorkspaceFolders.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-mcp-prs-",
      name: "mcp-pull-requests",
      environmentDescriptor: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      },
    }),
  ),
);

const makeElicitationClient = (
  key: string,
  elicitation: boolean,
  reply?: { readonly action: string; readonly state: string },
) => {
  const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpClientInput.McpClientInput, { request }),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2026-07-28",
          clientCapabilities: new McpSchema.ClientCapabilities(
            elicitation ? { elicitation: {} } : {},
          ),
          ...(reply === undefined
            ? {}
            : {
                inputResponses: { [key]: { action: reply.action } },
                requestState: reply.state,
              }),
        }),
      ),
    );
  return { request, provide };
};

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const realProjects = yield* ProjectService.ProjectService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const realWorkspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const guideRequests = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const syncRequests = yield* Ref.make<ReadonlyArray<number>>([]);
  const thread = options.thread ?? makeThread([]);
  const project = options.project ?? makeProject();
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      PullRequestSyncReactor.PullRequestSyncReactor,
      PullRequestSyncReactor.PullRequestSyncReactor.of({
        start: () => Effect.die("unused"),
        drain: Effect.void,
        requestSync: (key) => Ref.update(syncRequests, (recorded) => [...recorded, key.number]),
      }),
    ),
    Layer.succeed(
      PullRequestWatchService.PullRequestWatchService,
      PullRequestWatchService.PullRequestWatchService.of({
        setWatching: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed(options.projects ?? [project]),
      }),
    ),
    Layer.succeed(
      PullRequestReviewGuideService.PullRequestReviewGuideService,
      PullRequestReviewGuideService.PullRequestReviewGuideService.of({
        get: () => Effect.succeed(NO_GUIDE),
        generate: (input) =>
          Ref.update(guideRequests, (recorded) => [...recorded, input]).pipe(
            Effect.as({
              ...NO_GUIDE,
              run: {
                _tag: "Running" as const,
                headSha: "head-1",
                startedAt: "2026-10-11T00:00:00.000Z",
              },
              started: true,
            }),
          ),
      }),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...realOrchestrator,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
        dispatch,
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: () => Effect.succeed(project),
      ...options.pullRequests,
    }),
    gitManagerTestLayer({
      pullRequestDetail: ({ reference }) =>
        options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: ({ reference, diff }) =>
        Effect.gen(function* () {
          const detail = yield* (
            options.pullRequests?.detail?.({
              ...reference,
              allowStale: false,
            }) ?? Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            options.pullRequests?.activity?.(reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diffResult =
            diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...reference,
                      ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff: diffResult };
        }),
      ...options.git,
    }),
    Layer.succeed(
      WorkspaceFolders.WorkspaceFolders,
      WorkspaceFolders.WorkspaceFolders.of({
        ...realWorkspaceFolders,
        forThread: () =>
          Effect.succeed({
            folders: (project.trackedFolders ?? []).map((folder) => ({
              name: folder.name,
              path: folder.path,
              isGitRepository: true,
            })),
            extraRoots: [],
          }),
      }),
    ),
    options.spawner === undefined
      ? NodeServices.layer
      : Layer.merge(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
        ),
    options.pushHookApprovals === undefined
      ? PushHookApprovals.layerMemory
      : Layer.succeed(PushHookApprovals.PushHookApprovals, options.pushHookApprovals),
    ServerSettings.layerTest({}, options.managedPolicy),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(
            id === thread.id
              ? {
                  ...v2PullRequestThread(thread),
                  activeRunId: RunId.make("run:pr-test"),
                  status: "running",
                }
              : McpToolAccessTestkit.liveThreadShell(id),
          ),
      }),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
    inThread = true,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        invocation(capabilities, inThread),
      ),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, syncRequests, call };
});

it.layer(layerBaseSupport)("pull requests toolkit", (it) => {
  describe("pull request toolkit handlers", () => {
    it.effect("refuses a credential without the pull-requests capability", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_pull_requests", {}, ["preview"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "pull-requests",
          threadId: THREAD_ID,
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("asks a thread-less client for threadId only where the tool takes one", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const direct = yield* harness
          .call("pull_request_read", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(direct.message).toBe(
          "This tool requires a T3 thread: this MCP client is not running inside one.",
        );
        const threaded = yield* harness
          .call("list_thread_pull_requests", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(threaded.message).toBe(
          "Pass threadId: this MCP client is not running inside a T3 thread.",
        );
      }),
    );

    it.effect("links by URL with source agent on the token's thread", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
        });
        expect(result).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.link",
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 123,
            source: "agent",
          },
        ]);
      }),
    );

    it.effect.each([
      {
        url: "https://VCS.example.com/review/123456?view=files#comments",
        host: "vcs.example.com",
      },
      { url: "http://VCS.example.com:8080/review/123456", host: "vcs.example.com:8080" },
    ])(
      "preserves an unrecognised URL $url with an explicit repository and number",
      ({ url, host }) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ project: makeProject(null) });
          const result = yield* harness.call("link_pull_request", {
            url,
            repository: "Team/Project",
            number: 123456,
            host: "ignored.example.com",
          });
          expect(result).toEqual({
            host,
            repository: "team/project",
            number: 123456,
            url,
            alreadyLinked: false,
          });
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request.link", host, repository: "team/project", url },
          ]);
        }),
    );

    it.effect("keeps recognised URL fields authoritative over explicit target fields", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123",
          host: "vcs.example.com",
          repository: "team/project",
          number: 456,
        });
        expect(result).toMatchObject({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
        });
      }),
    );

    it.effect("deduplicates and unlinks an unrecognised URL by its explicit key", () =>
      Effect.gen(function* () {
        const url = "https://vcs.example.com/review/123456";
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(123456, { host: "vcs.example.com", repository: "team/project", url }),
          ]),
        });
        const input = { url, repository: "Team/Project", number: 123456 };
        expect(yield* harness.call("link_pull_request", input)).toMatchObject({
          alreadyLinked: true,
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* harness.call("unlink_pull_request", input)).toMatchObject({
          host: "vcs.example.com",
          repository: "team/project",
          number: 123456,
          wasLinked: true,
        });
      }),
    );

    it.effect.each([
      { url: "https://vcs.example.com/review/123456", repository: "team/project" },
      { url: "https://vcs.example.com/review/123456", number: 123456 },
      { url: "file:///review/123456", repository: "team/project", number: 123456 },
      { url: "https://github.com/team/project/issues/5", repository: "team/project", number: 5 },
      {
        url: "https://gitlab.acme.com/team/project/-/issues/5",
        repository: "team/project",
        number: 5,
      },
    ])("rejects an invalid or incomplete URL target %j", (input) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness.call("link_pull_request", input).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("rejects a non-PR URL on the project's own self-hosted forge", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "code.acme.com/team/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@code.acme.com:team/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "team/project",
          }),
        });
        const error = yield* harness
          .call("link_pull_request", {
            url: "https://code.acme.com/team/project/-/issues/5",
            repository: "team/project",
            number: 5,
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
      }),
    );

    it.effect("builds the URL in the project host's own shape", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "gitlab.com/group/sub/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@gitlab.com:group/sub/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "group/sub/project",
          }),
        });
        const result = yield* harness.call("link_pull_request", {
          repository: "group/sub/project",
          number: 42,
        });
        expect(result.url).toBe("https://gitlab.com/group/sub/project/-/merge_requests/42");
        expect(result.host).toBe("gitlab.com");
        const other = yield* harness.call("link_pull_request", {
          host: "gitlab.example.test",
          repository: "team/repo",
          number: 7,
        });
        expect(other.url).toBe("https://gitlab.example.test/team/repo/-/merge_requests/7");
        const onGitHub = yield* harness.call("link_pull_request", {
          host: "github.com",
          repository: "acme/web",
          number: 9,
        });
        expect(onGitHub.url).toBe("https://github.com/acme/web/pull/9");
      }),
    );

    it.effect("treats a duplicate link as alreadyLinked and refreshes its state", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(123)]),
          reject: (command) =>
            command.type === "thread.pull-request.link" ? "already linked" : null,
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/123",
        });
        expect(result.alreadyLinked).toBe(true);
        // regression: #58810 a settled thread's link kept the state it had at settle time
        expect(yield* Ref.get(harness.syncRequests)).toEqual([123]);
      }),
    );

    it.effect("unlinks a linked pull request and reports a missing one as wasLinked=false", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(5)]),
          reject: (command) =>
            command.type === "thread.pull-request.unlink" && command.number !== 5
              ? "not linked"
              : null,
        });
        const linked = yield* harness.call("unlink_pull_request", {
          repository: "t3tools/t3code",
          number: 5,
        });
        expect(linked).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 5,
          wasLinked: true,
          next: expect.stringContaining("settleThread:false"),
        });
        const missing = yield* harness.call("unlink_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(missing.wasLinked).toBe(false);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 5 },
        ]);
      }),
    );

    it.effect("unlinks a PR named by number alone in the project's repository", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: makeThread([makeLink(5)]) });
        expect(yield* harness.call("unlink_pull_request", { number: 5 })).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 5,
          wasLinked: true,
          next: expect.stringContaining("settleThread:false"),
        });
        expect(
          yield* harness
            .call("unlink_pull_request", { host: "gitlab.com", number: 5 })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });
      }),
    );

    it.effect("unlinks a PR linked by URL when named by its Bitbucket web path", () =>
      Effect.gen(function* () {
        const url = "https://acme.test/bitbucket/projects/WEB/repos/shop/pull-requests/7";
        const project = makeProject({
          canonicalKey: "acme.test/web/shop",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://acme.test/bitbucket/scm/web/shop.git",
          },
          provider: SourceControlProviderKind.make("bitbucket-data-center"),
          displayName: "WEB/shop",
          webUrl: "https://acme.test/bitbucket/projects/WEB/repos/shop",
        });
        const linking = yield* makeHarness({ project });
        const { host, repository } = yield* linking.call("link_pull_request", { url });
        const harness = yield* makeHarness({
          project,
          thread: makeThread([{ ...makeLink(7), host, repository, url }]),
        });
        expect(
          yield* harness.call("unlink_pull_request", {
            repository: "bitbucket/projects/WEB/repos/shop",
            number: 7,
          }),
        ).toMatchObject({ host: "acme.test", repository: "web/shop", wasLinked: true });
      }),
    );

    it.effect("links several pull requests in one call", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
        });
        const url = (number: number) => `https://github.com/t3tools/t3code/pull/${number}`;
        const result = yield* harness.call("link_pull_requests", {
          urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
        });
        expect(result).toEqual({
          linked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [2, 3] }],
          alreadyLinked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [1] }],
          linkedCount: 3,
          invalidUrls: ["https://example.com/not-a-pr"],
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 2, source: "agent" },
          { type: "thread.pull-request.link", number: 3, source: "agent" },
        ]);
        expect(yield* Ref.get(harness.syncRequests)).toEqual([1]);
      }),
    );

    it.effect("unlinks every visible pull request in the given states in one call", () =>
      Effect.gen(function* () {
        const withState = (number: number, state: "open" | "closed" | "merged") => {
          const link = makeLink(number, { headBranch: `branch-${number}` });
          return { ...link, snapshot: { ...link.snapshot!, state } };
        };
        const harness = yield* makeHarness({
          thread: makeThread([
            withState(1, "merged"),
            withState(2, "open"),
            withState(3, "closed"),
            makeLink(4),
            { ...withState(5, "merged"), source: "stack-dismissed" },
          ]),
        });
        const result = yield* harness.call("unlink_pull_requests", {
          states: ["closed", "merged"],
        });
        expect(result).toEqual({
          unlinked: [
            { host: "github.com", repository: "t3tools/t3code", state: "merged", numbers: [1] },
            { host: "github.com", repository: "t3tools/t3code", state: "closed", numbers: [3] },
          ],
          unlinkedCount: 2,
          remaining: 2,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 1 },
          { type: "thread.pull-request.unlink", number: 3 },
        ]);
      }),
    );

    it.effect("lists visible links with host state and derived chain order", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(3, { headBranch: "feat-c", baseBranch: "feat-b", source: "agent" }),
            makeLink(1, { headBranch: "feat-a", baseBranch: "main", source: "created" }),
            makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a", source: "agent" }),
            makeLink(9, { source: "stack-dismissed" }),
            makeLink(10),
          ]),
        });
        const result = yield* harness.call("list_thread_pull_requests", {});
        expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 10]);
        expect(result.pullRequests[2]).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 3,
          url: "https://github.com/t3tools/t3code/pull/3",
          source: "agent",
          watching: false,
          state: "open",
          title: "PR 3",
          headBranch: "feat-c",
          baseBranch: "feat-b",
          isDraft: false,
          stack: { kind: "derived", position: 3, size: 3 },
        });
        expect(result.pullRequests[3]).toMatchObject({
          number: 10,
          state: null,
          title: null,
          headBranch: null,
          stack: null,
        });
        expect(result.chains).toEqual([
          { kind: "derived", numbers: [1, 2, 3] },
          { kind: "derived", numbers: [10] },
        ]);
      }),
    );
  });

  describe("pull request guide tools", () => {
    it.effect(
      "writes guides through the project whose checkout is each pull request's repository",
      () =>
        Effect.gen(function* () {
          const other = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-web"),
          };
          // A fork's canonical key follows its upstream; its own repository is `origin`.
          const fork = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "https://github.com/acme/web.git",
              },
              origin: {
                canonicalKey: "github.com/someone/web",
                remoteUrl: "https://github.com/someone/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-fork"),
          };
          const harness = yield* makeHarness({ projects: [makeProject(), other, fork] });
          const result = yield* harness.call("write_pull_request_guides", {
            pullRequests: [
              { url: "https://github.com/acme/web/pull/7" },
              { repository: "t3tools/t3code", number: 12 },
              { url: "https://github.com/someone/else/pull/1" },
              { url: "https://github.com/someone/web/pull/3" },
            ],
          });
          expect(
            result.guides.map((guide) => [guide.repository, guide.number, guide.outcome]),
          ).toEqual([
            ["acme/web", 7, "started"],
            ["t3tools/t3code", 12, "started"],
            ["someone/else", 1, "failed"],
            ["someone/web", 3, "started"],
          ]);
          expect(result.guides[2]?.detail).toContain("No project in this environment");
          expect(
            (yield* Ref.get(harness.guideRequests)).map((ref) => [ref.projectId, ref.number]),
          ).toEqual([
            ["project-web", 7],
            [PROJECT_ID, 12],
            ["project-fork", 3],
          ]);
        }),
    );
  });

  describe("source control tools", () => {
    const branchThread = {
      ...makeThread([]),
      worktreePath: "/workspace/worktree",
      branchPullRequest: {
        projectId: PROJECT_ID,
        repository: "t3tools/t3code",
        number: 42,
        url: "https://github.com/t3tools/t3code/pull/42",
      },
    };
    const makeSummary = (
      overrides: Partial<PullRequestSummary> & { readonly state: PullRequestSummary["state"] },
    ): PullRequestSummary => ({
      provider: SourceControlProviderKind.make("github"),
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      url: "https://github.com/t3tools/t3code/pull/42",
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-08-02T00:00:00.000Z",
      ...overrides,
    });
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      capabilities: {
        artifacts: true,
        diff: true,
        comment: true,
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        mergeMethods: ["merge", "squash", "rebase"],
        search: true,
        review: {
          inlineComment: true,
          rangeComment: true,
          reply: true,
          resolve: true,
          verdicts: ["comment", "approve", "request-changes"],
        },
        reviewers: { request: true, listCandidates: true },
      },
      viewerPermissions: {
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        comment: true,
        resolve: true,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: true,
      },
      projectId: PROJECT_ID,
      projectTitle: "Project",
      workspaceRoot: "/workspace/project",
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      body: "Adds tools.",
      url: "https://github.com/t3tools/t3code/pull/42",
      state: "open",
      isDraft: false,
      visibility: "private",
      author: null,
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      headSha: "abc123",
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      labels: [],
      reviewers: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      checks: [
        { name: "CI", status: "success", description: null, url: null },
        { name: "Lint", status: "failure", description: "2 errors", url: null },
        { name: "E2E", status: "cancelled", description: null, url: null },
        { name: "Deploy", status: "pending", description: null, url: null },
        {
          name: "Approval",
          status: "action-required",
          description: null,
          url: null,
          placeholder: true,
        },
        { name: "Docs", status: "skipped", description: null, url: null },
        { name: "Preview", status: "neutral", description: null, url: null },
      ],
    };
    const reviewThread = (id: string, isResolved: boolean) => ({
      id,
      path: "a.ts",
      line: 1,
      side: "right" as const,
      isResolved,
      isOutdated: false,
      comments: [],
    });
    const activity: PullRequestActivity = {
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
      commits: [],
    };

    it.effect("reads the thread's branch PR compactly, adding only the sections asked", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const edited = {
          id: "edited",
          author: null,
          body: "Review completed",
          createdAt: "2026-11-01T00:00:00Z",
          editedAt: "2026-11-01T00:03:00Z",
          url: null,
        };
        const meta = { type: "generic", commitSha: detail.headSha!, updatedAt: detail.updatedAt };
        const reports = [7, 8].map((number) => ({ ...meta, number, name: "Coverage" }));
        const body = "All lines covered";
        const preview = { author: null, markdown: body, body, truncated: false };
        const pages: number[] = [];
        const collapsed = `Over budget.<!-- run:1 -->\n<details><summary><img alt="Failed"> 2 checks</summary>${"row\n".repeat(200)}</details>`;
        const bot = { login: "reporter", name: null, avatarUrl: null, isBot: true };
        let reviewThreadsTruncated = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            artifacts: ({ page, headSha }) => {
              expect(headSha).toBe(detail.headSha);
              pages.push(page);
              const rows = page === 1 ? [{ ...meta, number: 1, name: "Build" }] : reports;
              return Effect.succeed({
                items: rows.map((row) => ({ ...row, ...preview })),
                hasNextPage: page === 1,
              });
            },
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                comments: [
                  { ...edited, kind: "issue-comment" as const, path: null, reviewState: null },
                  {
                    ...edited,
                    id: "reset",
                    kind: "review" as const,
                    path: null,
                    reviewState: "APPROVED",
                    approvalConfirmed: false,
                  },
                  ...[
                    { id: "status", author: bot, kind: "issue-comment" as const },
                    { id: "finding", author: bot, kind: "review" as const },
                    { id: "human", author: null, kind: "issue-comment" as const },
                  ].map((comment) => ({
                    ...edited,
                    ...comment,
                    body: collapsed,
                    path: null,
                    reviewState: null,
                  })),
                ],
                commentCount: 5,
                currentApprovers: [{ login: "julius", name: null, avatarUrl: null }],
                reviewThreads: activity.reviewThreads.map((thread) => ({
                  ...thread,
                  comments: [edited],
                })),
                reviewThreadsTruncated,
              })),
          },
        });
        const compact = yield* harness.call("pull_request_read", {});
        expect(compact).toMatchObject({
          visibility: "private",
          headSha: "abc123",
          checks: {
            passed: 1,
            skipped: 1,
            neutral: 1,
            pending: 1,
            failed: ["Lint", "E2E"],
            incomplete: true,
          },
          unresolvedThreads: 1,
        });
        expect(compact.body).toBeUndefined();
        expect(compact.checkRuns).toBeUndefined();
        expect(compact.conversation).toBeUndefined();
        expect(compact.unresolvedThreadsTruncated).toBeUndefined();
        const result = yield* harness.call("pull_request_read", { include: ["body", "threads"] });
        expect(asked[1]).toEqual({
          projectId: PROJECT_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 42,
          allowStale: false,
        });
        expect(result.body).toBe("Adds tools.");
        expect(result.checkRuns).toBeUndefined();
        expect(result.conversation?.comments).toBeUndefined();
        expect(result.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual([
          "open-thread",
        ]);
        // Unfetched threads may be unresolved, so the compact count says it is partial.
        reviewThreadsTruncated = true;
        expect(yield* harness.call("pull_request_read", {})).toMatchObject({
          unresolvedThreads: 1,
          unresolvedThreadsTruncated: true,
        });
        const commentsOnly = yield* harness.call("pull_request_read", { include: ["comments"] });
        expect(commentsOnly.conversation?.truncated).toBe(false);
        expect(commentsOnly.conversation?.currentApprovers).toEqual(["julius"]);
        const timestamps = { createdAt: edited.createdAt, editedAt: edited.editedAt };
        expect(commentsOnly.conversation?.comments?.[0]).toMatchObject(timestamps);
        expect(
          commentsOnly.conversation?.comments?.find((comment) => comment.id === "reset"),
        ).toMatchObject({ reviewState: "APPROVED", approvalConfirmed: false });
        expect(result.conversation?.reviewThreads?.[0]?.comments[0]).toMatchObject(timestamps);
        // Only a bot's status report is shortened; its reviews and people's comments are not.
        const [status, ...whole] = commentsOnly.conversation!.comments!.slice(2);
        expect(status!.body).toBe(
          "Over budget.\n[Failed 2 checks: 865 characters left out, read with fullTextCursor]",
        );
        expect(whole).toMatchObject([{ body: collapsed }, { body: collapsed }]);
        const full = yield* harness.call("pull_request_read", { cursor: status!.fullTextCursor! });
        expect(full.conversation?.comments).toMatchObject([{ id: "status", body: collapsed }]);
        const open = yield* harness.call("pull_request_read", { include: ["checks"] });
        expect(open.checkRuns?.map((check) => check.name)).toEqual([
          "Lint",
          "E2E",
          "Deploy",
          "Approval",
        ]);
        const all = yield* harness.call("pull_request_read", {
          cursor: open.passedAndSkippedRunsCursor!,
        });
        expect(all.checkRuns).toHaveLength(detail.checks.length);
        expect(all.checkRuns?.slice(0, 2)).toEqual([
          { name: "CI", status: "success", url: null },
          { name: "Lint", status: "failure", description: "2 errors", url: null },
        ]);
        const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(threadsOnly.conversation?.truncated).toBe(true);
        expect(pages).toEqual([]);
        const first = yield* harness.call("pull_request_read", { include: ["artifacts"] });
        const last = yield* harness.call("pull_request_read", {
          cursor: first.artifacts!.nextCursor!,
        });
        expect(last.artifacts).toEqual({ items: reports, nextCursor: null });
        const search = yield* harness.call("pull_request_read", { artifact: "Coverage" });
        const match = yield* harness.call("pull_request_read", {
          cursor: search.artifacts!.nextCursor!,
        });
        expect(match.artifacts?.items).toEqual([{ ...reports[0], body }]);
        expect(pages).toEqual([1, 2, 1, 2]);
      }),
    );

    it.effect("keeps a bot's open details blocks and shortens the collapsed ones in them", () =>
      Effect.gen(function* () {
        const collapsed = `<details class="open" open-x="1" title= open><summary>Log</summary>${"x".repeat(500)}</details>`;
        const body = ['<details class="files" open>', '<details title="1 < 2 > 0" open>']
          .map((tag) => `${tag}\nNeeds approval: **pkg/proxy/OWNERS**\n\n${collapsed}\n</details>`)
          .join("\n\n");
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.succeed({
                ...activity,
                comments: [
                  {
                    id: "status",
                    kind: "issue-comment",
                    author: { login: "prow", name: null, avatarUrl: null, isBot: true },
                    body,
                    createdAt: "2026-07-01T00:00:00Z",
                    url: null,
                    path: null,
                    reviewState: null,
                  },
                ],
                commentCount: 1,
              }),
          },
        });
        const read = yield* harness.call("pull_request_read", { include: ["comments"] });
        const marker = `[Log: ${collapsed.length} characters left out, read with fullTextCursor]`;
        expect(read.conversation?.comments?.[0]?.body).toBe(body.replaceAll(collapsed, marker));
      }),
    );

    it.effect("reads an Azure DevOps PR by number at its organization and project", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "dev.azure.com/contoso/project/_git/repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://contoso@dev.azure.com/contoso/project/_git/repo",
            },
            provider: SourceControlProviderKind.make("azure-devops"),
            displayName: "contoso/project/_git/repo",
            owner: "contoso",
            name: "repo",
          }),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const result = yield* harness.call("pull_request_read", { number: 123 });
        expect(result).toMatchObject({
          host: "dev.azure.com",
          repository: "contoso/project/_git/repo",
          number: 123,
          url: "https://dev.azure.com/contoso/project/_git/repo/pullrequest/123",
        });
        expect(asked).toMatchObject([
          { host: "dev.azure.com", repository: "contoso/project/_git/repo", number: 123 },
        ]);
      }),
    );

    it.effect("reads a linked PR by number, keeping a recognised project host", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const linked = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
          url: "https://github.com/pingdotgg/t3code/pull/55282",
          source: "agent" as const,
          linkedAt: "2026-12-13T00:00:00Z",
          snapshot: null,
          stack: null,
        };
        const dismissed = {
          host: "github.com",
          repository: "other/repo",
          number: 55282,
          url: "https://github.com/other/repo/pull/55282",
          source: "stack-dismissed" as const,
          linkedAt: "2026-12-12T00:00:00Z",
          snapshot: null,
          stack: null,
        };
        const harness = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
          thread: makeThread([dismissed, linked]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const byRepoAndNumber = yield* harness.call("pull_request_read", {
          repository: "pingdotgg/t3code",
          number: 55282,
        });
        expect(byRepoAndNumber).toMatchObject({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
          url: linked.url,
        });
        const byNumberOnly = yield* harness.call("pull_request_read", { number: 55282 });
        expect(byNumberOnly).toMatchObject({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
        });
        expect(asked).toMatchObject([
          { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
          { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
        ]);

        // A recognised project host wins over a link to the same repository and number elsewhere.
        const projectAsked: Array<PullRequestRef> = [];
        const onGitHub = yield* makeHarness({
          thread: makeThread([
            {
              ...linked,
              host: "gitlab.com",
              repository: "t3tools/t3code",
              url: "https://gitlab.com/t3tools/t3code/-/merge_requests/55282",
            },
          ]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => projectAsked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        yield* onGitHub.call("pull_request_read", { number: 55282 });
        expect(projectAsked).toMatchObject([
          { host: "github.com", repository: "t3tools/t3code", number: 55282 },
        ]);
      }),
    );

    it.effect("pages a long conversation and the PR list through the cursors they return", () =>
      Effect.gen(function* () {
        const comment = (body: string): PullRequestThreadComment => ({
          id: body.slice(0, 8),
          author: null,
          body,
          createdAt: "2026-11-01T00:00:00Z",
          url: null,
        });
        const long = (id: string) => ({
          ...reviewThread(id, false),
          comments: [comment("x".repeat(20_000))],
        });
        const listed: Array<PullRequestListInput> = [];
        let firstResolved = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                reviewThreads: [
                  {
                    ...long("first"),
                    isResolved: firstResolved,
                    nextCommentsCursor: "later",
                  },
                  long("second"),
                  reviewThread("done-thread", true),
                ],
              })),
            threadComments: (input) =>
              Effect.succeed(
                input.cursor === "later"
                  ? { comments: [comment("reply")], nextCursor: null }
                  : { comments: [], nextCursor: null },
              ),
            list: (input) =>
              Effect.sync(() => listed.push(input)).pipe(
                Effect.as({
                  viewers: {},
                  providers: [],
                  entries: [],
                  errors: [],
                  truncated: input.cursors === undefined,
                  nextCursors: input.cursors === undefined ? { "t3tools/t3code": "page-2" } : {},
                }),
              ),
          },
        });
        const first = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(first.conversation?.reviewThreads).toMatchObject([
          { id: "first", moreComments: false, comments: [{}, { body: "reply" }] },
        ]);
        const cursor = first.conversation?.nextCursor;
        expect(cursor).toEqual(expect.any(String));
        // The agent resolves what it read; the next page still starts at the next thread.
        firstResolved = true;
        const second = yield* harness.call("pull_request_read", { cursor: cursor! });
        expect(second.conversation?.comments).toBeUndefined();
        expect(second.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual(["second"]);
        expect(second.conversation?.nextCursor).toBeNull();
        // A cursor past the current end finishes instead of repeating an empty page.
        const stale = Base64Url.encode(
          JSON.stringify({ threads: 99, comments: null, includeResolved: false }),
        );
        const past = yield* harness.call("pull_request_read", { cursor: stale });
        expect(past.conversation).toMatchObject({ reviewThreads: [], nextCursor: null });

        const page = yield* harness.call("pull_request_list", {});
        yield* harness.call("pull_request_list", { cursor: page.nextCursor! });
        expect(listed.map((input) => input.cursors)).toEqual([
          undefined,
          { "t3tools/t3code": "page-2" },
        ]);
        const invalid = yield* harness
          .call("pull_request_read", { cursor: "not-a-cursor" })
          .pipe(Effect.flip);
        expect(invalid._tag).toBe("PullRequestCursorInvalidError");
      }),
    );

    it.effect("does not pass off unsearched PRs as matches on a host without text search", () =>
      Effect.gen(function* () {
        const listWith = Effect.fn(function* (searchesOnHost: boolean) {
          const harness = yield* makeHarness({
            thread: branchThread,
            pullRequests: {
              list: () =>
                Effect.succeed({
                  viewers: {},
                  providers: [
                    {
                      host: "dev.azure.com",
                      kind: SourceControlProviderKind.make("azure-devops"),
                      searchesOnHost,
                      actions: [],
                      projectCount: 1,
                      configured: true,
                      detail: null,
                    },
                  ],
                  entries: [
                    {
                      provider: SourceControlProviderKind.make("azure-devops"),
                      host: "dev.azure.com",
                      projectId: branchThread.projectId,
                      projectTitle: "Project",
                      repository: "org/project/repo",
                      number: 7,
                      title: "Unrelated change",
                      url: "https://dev.azure.com/org/project/_git/repo/pullrequest/7",
                      author: null,
                      headBranch: "unrelated",
                      baseBranch: "main",
                      state: "open",
                      isDraft: false,
                      mergeability: "unknown",
                      additions: 0,
                      deletions: 0,
                      createdAt: "2026-11-01T00:00:00Z",
                      updatedAt: "2026-11-01T00:00:00Z",
                      viewerReviewRequested: false,
                      labels: [],
                    },
                  ],
                  errors: [],
                  truncated: true,
                  nextCursors: {},
                }),
            },
          });
          return yield* harness.call("pull_request_list", { query: "TICKET-4711", limit: 1 });
        });
        // Dropping the row or saying the host did not search both satisfy this.
        expect(yield* listWith(false)).not.toEqual(yield* listWith(true));
      }),
    );

    it.effect("reads the branch PR's guide when the call names none", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: branchThread });
        expect(yield* harness.call("read_pull_request_guide", {})).toMatchObject({
          repository: "t3tools/t3code",
          number: 42,
        });

        const none = yield* makeHarness();
        expect(yield* none.call("read_pull_request_guide", {}).pipe(Effect.flip)).toMatchObject({
          _tag: "PullRequestBranchHasNoneError",
        });

        // Unlinking and starting a run must not guess, and a client outside a thread has no branch.
        const unlink = yield* harness.call("unlink_pull_request", {}).pipe(Effect.flip);
        const outside = yield* harness
          .call("read_pull_request_guide", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(outside.message).toBe(unlink.message);
        const { guides } = yield* harness.call("write_pull_request_guides", { pullRequests: [{}] });
        expect(guides).toMatchObject([{ outcome: "failed", detail: unlink.message }]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* Ref.get(harness.guideRequests)).toEqual([]);
      }),
    );

    it.effect("reads the PR this thread opened before status sync reports it", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const opened = (headBranch: string) =>
          makeHarness({
            thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
            pullRequests: {
              summary: () =>
                Effect.succeed(
                  makeSummary({ state: "open", headBranch: GitRefName.make(headBranch) }),
                ),
              detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
              activity: () => Effect.succeed(activity),
            },
          });
        const harness = yield* opened("tools");
        yield* harness.call("pull_request_read", {});
        expect(asked).toMatchObject([{ number: 43 }]);

        // Before sync, the host says which branch it came from; another branch's is not this one.
        const moved = yield* opened("old");
        const unsynced = yield* moved.call("pull_request_read", {}).pipe(Effect.flip);
        expect(unsynced._tag).toBe("PullRequestBranchHasNoneError");

        // After a switch to another branch, the PR opened from the old one is not the branch's.
        const switched = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "created", headBranch: "old" })]),
            branch: "new",
          },
        });
        const error = yield* switched
          .call("pull_request_update", { title: "New title" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestBranchHasNoneError");
      }),
    );

    it.effect("merges pinned to the head the agent checked", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            runAction: (input) => Effect.sync(() => void actions.push(input)),
            summary: () => Effect.succeed(makeSummary({ state: "open" })),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          method: "squash",
          auto: true,
        });
        expect(result).toMatchObject({ number: 42, state: "open" });
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "enable-auto-merge",
            expectedHeadSha: "abc123",
            mergeMethod: "squash",
          },
        ]);
      }),
    );

    it.effect("a settlement write defect never turns an accepted merge into a failed merge", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            runAction: () => Effect.succeed(makeSummary({ state: "merged" })),
          },
          reject: () => {
            throw new Error("Settlement write failed");
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          settleThread: true,
        });
        expect(result.state).toBe("merged");
        expect(result.next).toContain("Do not merge again");
        expect(result.next).not.toContain("unsettle");
      }),
    );

    it.effect("a stack merge pins every open layer up to the PR", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        let landsStack = false;
        let lowerHead: string | undefined = "bbb";
        let targetHead = "stale";
        const layer = (number: number, state: "open" | "merged", headSha: string | undefined) => ({
          number,
          state,
          ...(headSha === undefined ? {} : { headSha }),
          headBranch: `layer-${number}`,
        });
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            mergeLandsStack: () => Effect.succeed(landsStack),
            stack: (_input, options) =>
              options?.bypassCache !== true
                ? Effect.die("a merge must not pin heads from the cache")
                : Effect.succeed({
                    id: "stack-1",
                    number: 7,
                    url: "https://github.com/acme/app/stacks/7",
                    base: "main",
                    layers: [
                      layer(40, "merged", "aaa"),
                      layer(41, "open", lowerHead),
                      layer(42, "open", targetHead),
                      layer(43, "open", "ddd"),
                    ],
                  }),
            runAction: (input) =>
              Effect.sync(() => {
                actions.push(input);
                return input.replyWithSummary ? makeSummary({ state: "merged" }) : undefined;
              }),
            summary: () => Effect.die("the merge was already confirmed"),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "ccc",
          stack: true,
          settleThread: false,
        });
        expect(result).toMatchObject({ number: 42, state: "merged" });
        expect(result.next).toBeUndefined();
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.merge-settlement",
            settleThread: false,
            pullRequests: [{ number: 41 }, { number: 42 }],
          },
        ]);
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "merge",
            stackNumber: 7,
            expectedStackHeads: [
              { number: 41, headSha: "bbb" },
              { number: 42, headSha: "ccc" },
            ],
          },
        ]);
        const fullHead = "c0ffee1234567890abcdef1234567890abcdef12";
        targetHead = fullHead;
        yield* harness.call("pull_request_merge", { expectedHeadSha: "c0ffee1", stack: true });
        expect(actions[1]?.expectedStackHeads).toEqual([
          { number: 41, headSha: "bbb" },
          { number: 42, headSha: fullHead },
        ]);
        lowerHead = undefined;
        const unpinned = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "ccc", stack: true })
          .pipe(Effect.flip);
        expect(unpinned._tag).toBe("PullRequestForgeError");
        expect(actions).toHaveLength(2);

        landsStack = true;
        yield* harness.call("pull_request_merge", {
          expectedHeadSha: fullHead,
          settleThread: false,
        });
        expect(actions[2]?.expectedStackHeads).toBeUndefined();
        expect((yield* Ref.get(harness.commands)).at(-1)).toMatchObject({
          pullRequests: [{ number: 41 }, { number: 42 }],
        });

        yield* harness.call("pull_request_merge", { expectedHeadSha: fullHead });
        expect((yield* Ref.get(harness.commands)).at(-1)).toMatchObject({
          settleThread: null,
          pullRequests: [{ number: 41 }, { number: 42 }],
        });
      }),
    );

    it.effect("re-running checks reopens a watch that saw its checks finish", () =>
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: "abc123",
          failedChecks: ["test"],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const rerun = (checksPending: boolean | undefined, reran: boolean) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              thread: {
                ...branchThread,
                pullRequests: [
                  makeLink(42, {
                    watch: checksPending === undefined ? watch : { ...watch, checksPending },
                  }),
                ],
              },
              pullRequests: {
                rerunChecks: () => Effect.succeed([{ name: "test", rerun: reran, detail: null }]),
              },
            });
            yield* harness.call("ci_rerun", {});
            return yield* Ref.get(harness.commands);
          });
        expect(yield* rerun(false, true)).toMatchObject([
          { type: "thread.pull-request-watch.checks-reopen", threadId: THREAD_ID },
        ]);
        // Nothing re-ran, or the watch has no answer to clear.
        expect(yield* rerun(false, false)).toEqual([]);
        expect(yield* rerun(undefined, true)).toEqual([]);
      }),
    );

    it.effect("opens a PR from the thread's worktree and links it even if dismissed", () =>
      Effect.gen(function* () {
        const opened: Array<{
          readonly cwd: string;
          readonly draft: boolean | undefined;
          readonly private: boolean | undefined;
        }> = [];
        const harness = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
            worktreePath: "/workspace/worktree",
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() =>
                opened.push({ cwd: input.cwd, draft: input.draft, private: input.private }),
              ).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          title: "Add tools",
          body: "Adds tools.",
          draft: true,
          private: true,
        });
        expect(result).toMatchObject({
          number: 43,
          created: true,
          next: expect.stringContaining("unlink_pull_request"),
        });
        expect(opened).toEqual([{ cwd: "/workspace/worktree", draft: true, private: true }]);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 43, source: "created" },
        ]);
      }),
    );

    it.effect("opens a PR from the one repository inside a project folder that is not one", () =>
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [{ path: "/workspace/project/site", name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual(["/workspace/project/site"]);
      }),
    );

    it.effect("opens a PR from a project folder that is a repository without a remote", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-root-" });
        yield* fs.makeDirectory(`${root}/.git`);
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            workspaceRoot: root,
            trackedFolders: [{ path: `${root}/site`, name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual([root]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("names the repositories when a project folder that is not one holds several", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [
              { path: "/workspace/project/site", name: "site", discovered: true },
              { path: "/workspace/project/api", name: "api", discovered: true },
            ],
          },
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* Effect.flip(
          harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." }),
        );
        expect(error.message).toContain("(site, api)");
      }),
    );

    describe("pull_request_create and the repository's push hooks", () => {
      const opened = (title: string) => ({
        status: "created" as const,
        url: "https://github.com/t3tools/t3code/pull/43",
        number: 43,
        baseBranch: "main",
        headBranch: "tools",
        title,
      });
      type PushHooks = Parameters<
        GitManager.GitManager["Service"]["createPullRequest"]
      >[0]["pushHooks"];
      const unapproved = (digest: string) =>
        new GitManager.GitPushHooksUnapprovedError({
          branch: "tools",
          files: ["/workspace/worktree/.husky/pre-push"],
          commands: [],
          digest,
        });
      /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
      const hooked = (digest: () => string) => {
        const attempts: Array<PushHooks> = [];
        const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
          Effect.suspend(() => {
            attempts.push(input.pushHooks);
            const hooks = input.pushHooks;
            return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
              ? Effect.succeed(opened(input.title))
              : Effect.fail(unapproved(digest()));
          });
        return { attempts, createPullRequest };
      };
      const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
        ...makeThread([]),
        runtimeMode,
        worktreePath: "/workspace/worktree",
      });
      const args = { title: "Add tools", body: "Adds tools." };
      /** A sessionless client: it is asked by the call's answer and calls again with the reply. */
      const asClient = (
        elicitation: boolean,
        reply?: { readonly action: string; readonly state: string },
      ) => makeElicitationClient("push-hooks", elicitation, reply);

      it.effect("a Full access thread pushes as it always has", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({
            thread: { ...lowerThread("full-access") },
            git,
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([undefined]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect.each([
        ["a Supervised thread", { thread: lowerThread("approval-required") }],
        [
          "a Full access thread above the administrator's limit",
          {
            thread: lowerThread("full-access"),
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { maxRuntimeMode: "auto" },
            },
          },
        ],
      ] as const)("%s runs no hook before a person is asked", ([, options]) =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ ...options, git });
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          // The only attempt approved no hook, so it pushed nothing.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-1 1");
          expect(asked?.inputRequests).toEqual({
            "push-hooks": {
              method: "elicitation/create",
              params: {
                mode: "form",
                message:
                  "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          });
        }),
      );

      it.effect("pushes with the hooks a person approved", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect("pushes nothing when the person declines", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "decline", state: "digest-1 1" });
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(client.provide, Effect.flip);
          expect(error).toMatchObject({
            _tag: "PullRequestForgeError",
            message:
              "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
          });
          expect(git.attempts).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
      );

      it.effect("asks again when the hooks are not the ones the person approved", () =>
        Effect.gen(function* () {
          // Edited after the question went out: the approval was for other contents.
          const git = hooked(() => "digest-2");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-2 2");
          expect(JSON.stringify(asked?.inputRequests)).toContain("(contents digest-2)");
        }),
      );

      /** A client with a session; `onAsk` runs when the server elicits approval. */
      const sessionClient = (onAsk: (message: string) => Effect.Effect<void>) => ({
        provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              }),
            ),
            Effect.provideService(
              McpSchema.McpServerClient,
              McpSchema.McpServerClient.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                clientInfo: { name: "pull-requests-test", version: "1" },
                initializePayload: {
                  protocolVersion: "2025-06-18",
                  capabilities: { elicitation: {} },
                  clientInfo: { name: "pull-requests-test", version: "1" },
                },
                getClient: Effect.succeed({
                  listRoots: () => Effect.die("unused"),
                  createMessage: () => Effect.die("unused"),
                  elicit: (request) =>
                    onAsk(request.message).pipe(
                      Effect.as({ action: "accept" as const, content: {} }),
                    ),
                }),
              }),
            ),
          ),
      });

      it.effect("pushes without a prompt when the push would run no hook", () =>
        Effect.gen(function* () {
          const attempts: Array<PushHooks> = [];
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: (input) =>
                Effect.sync(() => {
                  attempts.push(input.pushHooks);
                  return opened(input.title);
                }),
            },
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          // Still not an unrestricted push: a hook that appears later needs the approval too.
          expect(attempts).toEqual([{ approvedDigest: null }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect(
        "pushes with hooks off for a client that did not declare elicitation, and says so",
        () =>
          Effect.gen(function* () {
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* asClient(false).provide(
              harness.call("pull_request_create", args),
            );
            expect(result).toMatchObject({
              number: 43,
              created: true,
              note: "The repository's push hooks were not run, because this client cannot ask a person to approve them.",
            });
            expect(git.attempts).toEqual([{ approvedDigest: null }, "off"]);
          }),
      );

      describe("in a thread whose adapter shows the request to the person", () => {
        const UNCONFIRMED =
          "T3 Code has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
        const QUESTION =
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?";
        /** The thread's requests, kept for an adapter that passes on what the person answered. */
        const shown = Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
          const provide =
            (client: ReturnType<typeof asClient>) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.provideService(McpClientInput.McpClientInput, {
                  request: client.request,
                  sessions,
                }),
                client.provide,
              );
          return { sessions, provide };
        });
        /** One call that ends asking; returns the state its request went out with. */
        const ask = (
          harness: Effect.Success<ReturnType<typeof makeHarness>>,
          provide: Effect.Success<typeof shown>["provide"],
        ) =>
          Effect.gen(function* () {
            const client = asClient(true);
            yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
            return Ref.getUnsafe(client.request)!.requestState!;
          });

        it.effect("a reply that accepts pushes nothing when the person approved nothing", () =>
          Effect.gen(function* () {
            const { provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            // The attempt that asked, and none after the reply.
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* Ref.get(harness.commands)).toEqual([]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, QUESTION, true);

            const result = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })));
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
            // One approval is one push: the same reply sent again is not one.
            const again = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(again).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toHaveLength(2);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, a reply that accepts pushes nothing without the person", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const error = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient(() => Effect.void).provide,
              Effect.flip,
            );
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, QUESTION)).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient((message) => sessions.answerApprovalRequests(THREAD_ID, message, true))
                .provide,
            );
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect(
          "uses a thread's direct approval handler and refuses unconfirmed without blaming a decline",
          () =>
            Effect.gen(function* () {
              const sessions = yield* McpProviderSessions.McpProviderSessions;
              const seen: Array<{
                readonly threadId: ThreadId;
                readonly message: string;
                readonly pushHooks: unknown;
              }> = [];
              let nextDecision: McpProviderSessions.T3ApprovalDecision = "accepted";
              const handler: McpProviderSessions.T3ApprovalHandler = (request) =>
                Effect.sync(() => {
                  seen.push({
                    threadId: request.threadId,
                    message: request.message,
                    pushHooks: request.pushHooks,
                  });
                  return nextDecision;
                });
              yield* sessions.registerApprovalHandler(THREAD_ID, handler);
              const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                effect.pipe(
                  Effect.provideService(McpClientInput.McpClientInput, {
                    request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                    sessions,
                  }),
                );

              const acceptedGit = hooked(() => "digest-1");
              const acceptedHarness = yield* makeHarness({
                thread: lowerThread("auto"),
                git: acceptedGit,
              });
              const created = yield* acceptedHarness
                .call("pull_request_create", args)
                .pipe(provide);
              expect(created).toMatchObject({ number: 43, created: true });
              expect(acceptedGit.attempts).toEqual([
                { approvedDigest: null },
                { approvedDigest: "digest-1" },
              ]);
              expect(seen).toEqual([
                {
                  threadId: THREAD_ID,
                  message: QUESTION,
                  pushHooks: { branch: "tools", files: [".husky/pre-push"], commands: [] },
                },
              ]);

              nextDecision = "unconfirmed";
              const unconfirmedGit = hooked(() => "digest-1");
              const unconfirmedHarness = yield* makeHarness({
                thread: lowerThread("auto"),
                git: unconfirmedGit,
              });
              const unconfirmedError = yield* unconfirmedHarness
                .call("pull_request_create", args)
                .pipe(provide, Effect.flip);
              expect(unconfirmedError).toMatchObject({
                _tag: "PullRequestForgeError",
                message: UNCONFIRMED,
              });
              expect(unconfirmedGit.attempts).toEqual([{ approvedDigest: null }]);
              yield* sessions.unregisterApprovalHandler(THREAD_ID, handler);
            }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect(
          "remembers a global core.hooksPath approval across repositories until the hook digest changes",
          () =>
            Effect.gen(function* () {
              const { sessions, provide } = yield* shown;
              const sharedApprovals = yield* PushHookApprovals.PushHookApprovals;
              let currentDigest = "global-digest-1";
              const unapprovedGlobal = () =>
                new GitManager.GitPushHooksUnapprovedError({
                  branch: "tools",
                  files: ["/Users/rexios/Library/Application Support/ggshield/git-hooks/pre-push"],
                  commands: [],
                  digest: currentDigest,
                  global: true,
                });
              const attempts: Array<PushHooks> = [];
              const git = {
                createPullRequest: (
                  input: Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0],
                ) =>
                  Effect.suspend(() => {
                    attempts.push(input.pushHooks);
                    const hooks = input.pushHooks;
                    return hooks === undefined ||
                      hooks === "off" ||
                      hooks.approvedDigest === currentDigest
                      ? Effect.succeed(opened(input.title))
                      : Effect.fail(unapprovedGlobal());
                  }),
              };
              const repoA = yield* makeHarness({
                thread: { ...lowerThread(), worktreePath: "/workspace/repo-a" },
                project: { ...makeProject(), workspaceRoot: "/workspace/repo-a" },
                git,
                pushHookApprovals: sharedApprovals,
              });
              const globalQuestion =
                "Push tools and run your global hook file /Users/rexios/Library/Application Support/ggshield/git-hooks/pre-push (remembered across repositories, contents global-d)?";
              const clientA = asClient(true);
              yield* repoA.call("pull_request_create", args).pipe(provide(clientA), Effect.flip);
              const askedA = Ref.getUnsafe(clientA.request);
              expect(askedA?.inputRequests?.["push-hooks"]).toMatchObject({
                method: "elicitation/create",
                params: { message: globalQuestion },
              });
              const state = askedA!.requestState!;
              yield* sessions.answerApprovalRequests(THREAD_ID, globalQuestion, true);
              const first = yield* repoA
                .call("pull_request_create", args)
                .pipe(provide(asClient(true, { action: "accept", state })));
              expect(first).toMatchObject({ number: 43, created: true });

              // Different repository with the same global hook digest succeeds without re-prompting.
              const repoB = yield* makeHarness({
                thread: { ...lowerThread(), worktreePath: "/workspace/repo-b" },
                project: { ...makeProject(), workspaceRoot: "/workspace/repo-b" },
                git,
                pushHookApprovals: sharedApprovals,
              });
              const clientB = asClient(true);
              const second = yield* repoB.call("pull_request_create", args).pipe(provide(clientB));
              expect(second).toMatchObject({ number: 43, created: true });
              expect(Ref.getUnsafe(clientB.request)).toBeUndefined();

              // Editing the global hook file produces a new digest and prompts again.
              currentDigest = "global-digest-2";
              const clientChanged = asClient(true);
              yield* repoB
                .call("pull_request_create", args)
                .pipe(provide(clientChanged), Effect.flip);
              expect(Ref.getUnsafe(clientChanged.request)?.requestState).toContain(
                "global-digest-2 global 1",
              );
            }).pipe(
              Effect.provide(Layer.merge(McpProviderSessions.layer, PushHookApprovals.layerMemory)),
            ),
        );

        it.effect(
          "treats a silent auto-decline without a user answer in the app as unconfirmed rather than declined",
          () =>
            Effect.gen(function* () {
              const { provide } = yield* shown;
              const git = hooked(() => "digest-1");
              const harness = yield* makeHarness({ thread: lowerThread(), git });
              const state = yield* ask(harness, provide);

              const error = yield* harness
                .call("pull_request_create", args)
                .pipe(provide(asClient(true, { action: "decline", state })), Effect.flip);
              expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
              expect(git.attempts).toEqual([{ approvedDigest: null }]);
            }).pipe(Effect.provide(McpProviderSessions.layer)),
        );
      });

      it.effect("asks a client with a session over that session and waits for the answer", () =>
        Effect.gen(function* () {
          const asked: Array<string> = [];
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const result = yield* harness
            .call("pull_request_create", args)
            .pipe(sessionClient((message) => Effect.sync(() => void asked.push(message))).provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(asked).toEqual([
            "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
          ]);
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }),
      );
    });

    it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
      Effect.gen(function* () {
        const calls: Array<object> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            respondToThread: ({ threadId, body, resolved }) =>
              Effect.sync(() => {
                calls.push({ threadId, body, resolved });
                return threadId === "locked-thread"
                  ? {
                      resolutionError: new PullRequestOperationError({
                        operation: "setThreadResolution",
                        detail: "Locked.",
                      }),
                    }
                  : {};
              }),
          },
        });
        const result = yield* harness.call("pull_request_respond", {
          reviewThreadId: "open-thread",
          body: "Fixed.",
          resolved: true,
        });
        expect(result).toMatchObject({ replied: true, resolved: true });
        expect(calls).toEqual([{ threadId: "open-thread", body: "Fixed.", resolved: true }]);
        const partial = yield* harness
          .call("pull_request_respond", {
            reviewThreadId: "locked-thread",
            body: "Fixed.",
            resolved: true,
          })
          .pipe(Effect.flip);
        expect(partial.message).toContain("The reply was posted");
        const error = yield* harness
          .call("pull_request_respond", { body: "Done", resolved: true })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestNothingToDoError");
      }),
    );

    it.effect("saves a large diff to an owner-only file named by its head commit", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const small =
          "diff --git a/old.sql b/new.sql\nsimilarity index 90%\nrename from old.sql\nrename to new.sql\n--- a/old.sql\n+++ b/new.sql\n@@ -1,2 +1,2 @@\n kept\r+50%\r-10%\n--- a comment\n+++ b\n";
        const large = `${small}diff --git a/gen.ts b/gen.ts\n--- a/gen.ts\n+++ b/gen.ts\n@@ -0,0 +1,900 @@\n${"+export const generated = 1;\n".repeat(900)}`;
        // GitHub keeps a file's header when it withholds the hunks.
        const firstPatch =
          large +
          "diff --git a/empty b/empty\nnew file mode 100644\n" +
          "diff --git a/gone b/gone\ndeleted file mode 100644\n" +
          "diff --git a/run b/run\nold mode 100644\nnew mode 100755\n" +
          "diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n" +
          "diff --git a/logo b/logo\nBinary files a/logo and b/logo differ\n" +
          "diff --git a/old.csv b/new.csv\nrename from old.csv\nrename to new.csv\n--- a/old.csv\n+++ b/new.csv\n";
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch: firstPatch,
            truncated: true,
            nextCursor: "2",
            omittedFileStats: [
              { path: "new.csv", additions: 12, deletions: 3 },
              { path: "huge.json", additions: 7, deletions: 5 },
            ],
          },
          "2": { patch: large, truncated: false, nextCursor: "3" },
          "3": {
            patch: "diff --git a/unknown b/unknown\n",
            truncated: true,
            omittedFileStats: [{ path: "unknown", additions: 0, deletions: 0 }],
            nextCursor: "4",
          },
          "4": { patch: small, truncated: false, nextCursor: null },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () => Effect.succeed(activity),
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
          },
        });
        const first = (yield* harness.call("pull_request_read", { include: ["diff"] })).diff!;
        expect(first).toMatchObject({
          files: [
            "1\t1\told.sql => new.sql",
            "900\t0\tgen.ts",
            "0\t0\tempty (created)",
            "0\t0\tgone (deleted)",
            "0\t0\trun (mode 100644 => 100755)",
            "0\t0\told => new",
            "-\t-\tlogo (binary)",
            "12\t3\told.csv => new.csv (not in the patch)",
            "7\t5\thuge.json (not in the patch)",
          ].join("\n"),
          truncated: true,
        });
        expect(first.patch).toBeUndefined();
        expect(first.patchFile).toMatch(/t3tools-t3code-42-abc123\.patch$/);
        expect(yield* fs.readFileString(first.patchFile!)).toBe(firstPatch);
        expect((yield* fs.stat(first.patchFile!)).mode & 0o777).toBe(0o600);
        const second = (yield* harness.call("pull_request_read", { cursor: first.nextCursor! }))
          .diff!;
        expect(second.patchFile).toMatch(/t3tools-t3code-42-abc123-from-2\.patch$/);
        const third = (yield* harness.call("pull_request_read", { cursor: second.nextCursor! }))
          .diff!;
        expect(third.files).toBe("?\t?\tunknown (not in the patch)");
        const last = yield* harness.call("pull_request_read", { cursor: third.nextCursor! });
        expect(last.diff).toEqual({ patch: small, truncated: false, nextCursor: null });
      }),
    );

    it.effect("places review comments by the diff page that shows their line", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch:
              "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
            truncated: false,
            nextCursor: "second",
          },
          second: {
            patch:
              "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n" +
              "diff --git a/old.ts b/renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n" +
              "diff --git a/ old.txt  b/ renamed.txt \n--- a/ old.txt \t\n+++ b/ renamed.txt \t\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n",
            truncated: false,
            nextCursor: null,
          },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
            { path: "a.ts", line: 1, side: "old", body: "Keep this." },
            { path: "renamed.ts", line: 2, startLine: 1, body: "Check rename." },
            { path: " renamed.txt ", line: 2, body: "Check spaced path." },
          ],
        });
        expect(reviews).toMatchObject([
          {
            number: 42,
            verdict: "request-changes",
            body: "Two things.",
            comments: [
              {
                path: "b.ts",
                position: { kind: "added", newLine: 10 },
                startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
              },
              { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
              {
                path: "renamed.ts",
                oldPath: "old.ts",
                position: { kind: "added", newLine: 2 },
                startPosition: { kind: "context", oldLine: 1, newLine: 1, side: "right" },
              },
              {
                path: " renamed.txt ",
                oldPath: " old.txt ",
                position: { kind: "added", newLine: 2 },
              },
            ],
          },
        ]);
        expect(reviews[0]!.comments[0]).not.toHaveProperty("oldPath");
        expect(reviews[0]!.comments[1]).not.toHaveProperty("oldPath");

        // A line the diff never shows fails before anything is posted.
        const error = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "a.ts", line: 40, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(error.message).toContain("a.ts line 40 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);

        // A range whose start the diff shows names its end, the line that is missing.
        const rangeError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(rangeError.message).toContain("b.ts line 40 (new side) is not in this PR's diff");

        // A range whose end the diff shows still names its start.
        const startError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(startError.message).toContain("b.ts line 2 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);
      }),
    );

    it.effect("pins a review to the head the caller read, and approves only with one", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "approve",
          expectedHeadSha: "abc1234def5678",
        });
        expect(reviews).toMatchObject([{ verdict: "approve", expectedHeadSha: "abc1234def5678" }]);

        const error = yield* harness
          .call("pull_request_review", { verdict: "approve" })
          .pipe(Effect.flip);
        expect(error.message).toContain("expectedHeadSha");
        expect(reviews).toHaveLength(1);

        yield* harness.call("pull_request_review", { verdict: "comment", body: "A question." });
        expect(reviews).toHaveLength(2);
        expect(reviews[1]).not.toHaveProperty("expectedHeadSha");
      }),
    );

    it.effect("updates labels, requests reviewers by login, and closes the PR", () =>
      Effect.gen(function* () {
        const calls: Array<unknown> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            setLabels: (input) =>
              Effect.sync(() => void calls.push(["labels", input.labels, input.applied])),
            reviewerCandidates: (input) =>
              Effect.succeed({
                candidates: [
                  {
                    id: "MDQ6VXNlcjE=",
                    kind: "user",
                    login: input.query === "Octo" ? "octo" : "x",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                  {
                    id: "core",
                    kind: "team",
                    login: "acme/core",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                ],
                truncated: false,
              }),
            requestReviewers: (input) =>
              Effect.sync(() => void calls.push(["reviewers", input.reviewers])),
            runAction: (input) => Effect.sync(() => void calls.push(["action", input.action])),
          },
        });
        yield* harness.call("pull_request_update", {
          addLabels: ["bug"],
          removeLabels: ["wip"],
          requestReviewers: ["Octo", "acme/core"],
          state: "closed",
        });
        expect(calls).toEqual([
          ["labels", ["bug"], true],
          ["labels", ["wip"], false],
          [
            "reviewers",
            [
              { id: "MDQ6VXNlcjE=", kind: "user" },
              { id: "core", kind: "team" },
            ],
          ],
          ["action", "close"],
        ]);
        const unknown = yield* harness
          .call("pull_request_update", { requestReviewers: ["nobody"] })
          .pipe(Effect.flip);
        expect(unknown.message).toContain("No reviewer named nobody");
      }),
    );

    it.effect(
      "lists CI runs, reads run logs by runId, approves runs, dispatches, and lists releases",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: branchThread,
            pullRequests: {
              listWorkflowRuns: (input) =>
                Effect.succeed([
                  {
                    id: 501,
                    name: input.workflow ?? "CI",
                    status: "completed",
                    conclusion: "failure",
                    headBranch: input.branch ?? "fork",
                    headSha: "abc123",
                    event: input.event ?? "push",
                    createdAt: "2026-12-29T12:00:00Z",
                    url: "https://github.com/t3tools/t3code/actions/runs/501",
                  },
                ]),
              workflowRunLogs: (input) =>
                Effect.succeed([
                  {
                    name: input.job ?? "test",
                    url: `https://github.com/t3tools/t3code/actions/runs/${input.runId}/job/9`,
                    log: "line 1\nerror",
                    truncated: false,
                    detail: null,
                  },
                ]),
              inspectWorkflowRunsForApproval: (input) =>
                Effect.succeed(
                  input.runId !== undefined
                    ? [
                        {
                          id: input.runId,
                          name: "Fork CI",
                          headSha: "deadbeef1234567890",
                          contributor: "alice",
                          url: `https://github.com/t3tools/t3code/actions/runs/${input.runId}`,
                        },
                      ]
                    : [
                        {
                          id: 601,
                          name: "PR CI",
                          headSha: "cafebabe1234567890",
                          contributor: "bob",
                          url: "https://github.com/t3tools/t3code/actions/runs/601",
                        },
                      ],
                ),
              approveWorkflowRuns: (input) =>
                Effect.succeed(
                  input.runId !== undefined
                    ? [
                        {
                          id: input.runId,
                          name: "Fork CI",
                          url: `https://github.com/t3tools/t3code/actions/runs/${input.runId}`,
                        },
                      ]
                    : [
                        {
                          id: 601,
                          name: "PR CI",
                          url: "https://github.com/t3tools/t3code/actions/runs/601",
                        },
                      ],
                ),
              dispatchWorkflow: () =>
                Effect.succeed({
                  runId: 701,
                  runUrl: "https://github.com/t3tools/t3code/actions/runs/701",
                }),
              listReleases: () =>
                Effect.succeed([
                  {
                    tag: "v0.1.0",
                    name: "Release 0.1.0",
                    draft: false,
                    prerelease: false,
                    publishedAt: "2026-12-29T12:00:00Z",
                    url: "https://github.com/t3tools/t3code/releases/tag/v0.1.0",
                    assets: ["R5-Code.dmg"],
                  },
                ]),
            },
          });

          const runs = yield* harness.call("ci_runs", {
            workflow: "fork-release.yml",
            branch: "fork",
          });
          expect(runs).toMatchObject({
            host: "github.com",
            repository: "t3tools/t3code",
            runs: [{ id: 501, name: "fork-release.yml" }],
          });

          const logs = yield* harness.call("ci_logs", {
            runId: 501,
            job: "build",
            failedOnly: false,
          });
          expect(logs).toMatchObject({
            host: "github.com",
            repository: "t3tools/t3code",
            runId: 501,
            url: "https://github.com/t3tools/t3code/actions/runs/501",
            checks: [{ name: "build", log: "line 1\nerror" }],
          });

          const runPrompt = makeElicitationClient("ci-approve", true);
          yield* harness.call("ci_approve", { runId: 555 }).pipe(runPrompt.provide, Effect.flip);
          const runRequest = Ref.getUnsafe(runPrompt.request);
          expect(runRequest?.inputRequests?.["ci-approve"]).toMatchObject({
            method: "elicitation/create",
            params: {
              message:
                'Approve GitHub Actions workflow "Fork CI" (run #555) on t3tools/t3code for contributor alice at commit deadbeef1234567890?',
            },
          });
          const approvedRun = yield* harness.call("ci_approve", { runId: 555 }).pipe(
            makeElicitationClient("ci-approve", true, {
              action: "accept",
              state: runRequest!.requestState!,
            }).provide,
          );
          expect(approvedRun).toMatchObject({
            host: "github.com",
            repository: "t3tools/t3code",
            approved: [{ id: 555 }],
          });

          const prPrompt = makeElicitationClient("ci-approve", true);
          yield* harness.call("ci_approve", { number: 42 }).pipe(prPrompt.provide, Effect.flip);
          const prRequest = Ref.getUnsafe(prPrompt.request);
          expect(prRequest?.inputRequests?.["ci-approve"]).toMatchObject({
            method: "elicitation/create",
            params: {
              message:
                'Approve GitHub Actions workflow "PR CI" (run #601) on t3tools/t3code#42 for contributor bob at commit cafebabe1234567890?',
            },
          });
          const approvedPr = yield* harness.call("ci_approve", { number: 42 }).pipe(
            makeElicitationClient("ci-approve", true, {
              action: "accept",
              state: prRequest!.requestState!,
            }).provide,
          );
          expect(approvedPr).toMatchObject({
            host: "github.com",
            repository: "t3tools/t3code",
            number: 42,
            approved: [{ id: 601, name: "PR CI" }],
          });

          const dispatched = yield* harness.call("ci_dispatch", {
            workflow: "fork-release.yml",
            ref: "fork",
          });
          expect(dispatched).toEqual({
            host: "github.com",
            repository: "t3tools/t3code",
            workflow: "fork-release.yml",
            ref: "fork",
            dispatched: true,
            runId: 701,
            runUrl: "https://github.com/t3tools/t3code/actions/runs/701",
          });

          const releases = yield* harness.call("release_list", { limit: 5 });
          expect(releases).toMatchObject({
            host: "github.com",
            repository: "t3tools/t3code",
            releases: [{ tag: "v0.1.0", assets: ["R5-Code.dmg"] }],
          });
        }),
    );

    it.effect(
      "ci_approve enforces single-use human confirmation, refuses unavailable/declined/changed-SHA/replayed approvals, and forwards expectedHeadSha and expectedRunIds",
      () =>
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
          let currentSha = "1111111111111111111111111111111111111111";
          let pendingPrRuns: ReadonlyArray<{
            readonly id: number;
            readonly name: string;
            readonly headSha: string;
            readonly contributor: string | null;
            readonly url: string | null;
          }> = [];
          const approveCalls: Array<{
            readonly runId?: number | undefined;
            readonly number?: number | undefined;
            readonly expectedHeadSha?: string | undefined;
            readonly expectedRunIds?: ReadonlyArray<number> | undefined;
          }> = [];
          const harness = yield* makeHarness({
            thread: { ...makeThread([]), runtimeMode: "full-access" },
            pullRequests: {
              inspectWorkflowRunsForApproval: (input) =>
                Effect.succeed(
                  input.runId !== undefined
                    ? [
                        {
                          id: input.runId,
                          name: "Deploy\nSpoof",
                          headSha: currentSha,
                          contributor: "outside-contrib",
                          url: `https://github.com/t3tools/t3code/actions/runs/${input.runId}`,
                        },
                      ]
                    : pendingPrRuns,
                ),
              approveWorkflowRuns: (input) => {
                approveCalls.push({
                  runId: input.runId,
                  number: input.number,
                  expectedHeadSha: input.expectedHeadSha,
                  expectedRunIds: input.runId === undefined ? input.expectedRunIds : undefined,
                });
                return Effect.succeed([
                  {
                    id: input.runId ?? 601,
                    name: "Deploy Spoof",
                    url: `https://github.com/t3tools/t3code/actions/runs/${input.runId ?? 601}`,
                  },
                ]);
              },
            },
          });

          const withSession =
            (client: ReturnType<typeof makeElicitationClient>) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.provideService(McpClientInput.McpClientInput, {
                  request: client.request,
                  sessions,
                }),
                client.provide,
              );

          // Without elicitation support, ci_approve must refuse even in full-access mode.
          const unavailableErr = yield* harness
            .call("ci_approve", { runId: 777 })
            .pipe(withSession(makeElicitationClient("ci-approve", false)), Effect.flip);
          expect(unavailableErr.message).toContain("requires explicit human confirmation");
          expect(approveCalls).toEqual([]);

          // Empty pending list on PR form returns approved: [] without prompting.
          const emptyPr = yield* harness
            .call("ci_approve", { number: 42 })
            .pipe(withSession(makeElicitationClient("ci-approve", false)));
          expect(emptyPr).toMatchObject({ number: 42, approved: [] });

          // Prompt sanitizes newlines in workflow names and asks for confirmation.
          const question1 =
            'Approve GitHub Actions workflow "Deploy Spoof" (run #777) on t3tools/t3code for contributor outside-contrib at commit 1111111111111111111111111111111111111111?';
          const promptClient = makeElicitationClient("ci-approve", true);
          yield* harness
            .call("ci_approve", { runId: 777 })
            .pipe(withSession(promptClient), Effect.flip);
          const req = Ref.getUnsafe(promptClient.request);
          expect(req?.inputRequests?.["ci-approve"]).toMatchObject({
            method: "elicitation/create",
            params: { message: question1 },
          });

          // Decline never approves.
          yield* sessions.answerApprovalRequests(THREAD_ID, question1, false);
          const declinedErr = yield* harness.call("ci_approve", { runId: 777 }).pipe(
            withSession(
              makeElicitationClient("ci-approve", true, {
                action: "decline",
                state: req!.requestState!,
              }),
            ),
            Effect.flip,
          );
          expect(declinedErr.message).toContain("declined");
          expect(approveCalls).toEqual([]);

          // Force-push changing headSha between prompt and accept is rejected cleanly.
          const promptShaChange = makeElicitationClient("ci-approve", true);
          yield* harness
            .call("ci_approve", { runId: 777 })
            .pipe(withSession(promptShaChange), Effect.flip);
          const reqShaChange = Ref.getUnsafe(promptShaChange.request);
          yield* sessions.answerApprovalRequests(THREAD_ID, question1, true);
          currentSha = "2222222222222222222222222222222222222222";
          const changedErr = yield* harness.call("ci_approve", { runId: 777 }).pipe(
            withSession(
              makeElicitationClient("ci-approve", true, {
                action: "accept",
                state: reqShaChange!.requestState!,
              }),
            ),
            Effect.flip,
          );
          expect(changedErr.message).toContain("changed after confirmation");
          expect(approveCalls).toEqual([]);

          // Fresh prompt + human accept forwards expectedHeadSha and succeeds.
          const question2 =
            'Approve GitHub Actions workflow "Deploy Spoof" (run #777) on t3tools/t3code for contributor outside-contrib at commit 2222222222222222222222222222222222222222?';
          const prompt2 = makeElicitationClient("ci-approve", true);
          yield* harness.call("ci_approve", { runId: 777 }).pipe(withSession(prompt2), Effect.flip);
          const req2 = Ref.getUnsafe(prompt2.request);
          yield* sessions.answerApprovalRequests(THREAD_ID, question2, true);
          const approved = yield* harness.call("ci_approve", { runId: 777 }).pipe(
            withSession(
              makeElicitationClient("ci-approve", true, {
                action: "accept",
                state: req2!.requestState!,
              }),
            ),
          );
          expect(approved).toMatchObject({ approved: [{ id: 777 }] });

          // Single-use: replaying the already-accepted requestState is rejected as unconfirmed.
          const replayErr = yield* harness.call("ci_approve", { runId: 777 }).pipe(
            withSession(
              makeElicitationClient("ci-approve", true, {
                action: "accept",
                state: req2!.requestState!,
              }),
            ),
            Effect.flip,
          );
          expect(replayErr.message).toContain("no confirmation from the person");

          // PR form forwards both expectedHeadSha and exact confirmed expectedRunIds.
          pendingPrRuns = [
            {
              id: 601,
              name: "PR CI",
              headSha: "3333333333333333333333333333333333333333",
              contributor: "bob",
              url: "https://github.com/t3tools/t3code/actions/runs/601",
            },
          ];
          const prQuestion =
            'Approve GitHub Actions workflow "PR CI" (run #601) on t3tools/t3code#42 for contributor bob at commit 3333333333333333333333333333333333333333?';
          const prPrompt = makeElicitationClient("ci-approve", true);
          yield* harness
            .call("ci_approve", { number: 42 })
            .pipe(withSession(prPrompt), Effect.flip);
          const prReq = Ref.getUnsafe(prPrompt.request);
          yield* sessions.answerApprovalRequests(THREAD_ID, prQuestion, true);
          yield* harness.call("ci_approve", { number: 42 }).pipe(
            withSession(
              makeElicitationClient("ci-approve", true, {
                action: "accept",
                state: prReq!.requestState!,
              }),
            ),
          );
          expect(approveCalls).toEqual([
            {
              runId: 777,
              number: undefined,
              expectedHeadSha: "2222222222222222222222222222222222222222",
              expectedRunIds: undefined,
            },
            {
              runId: undefined,
              number: 42,
              expectedHeadSha: "3333333333333333333333333333333333333333",
              expectedRunIds: [601],
            },
          ]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
    );
  });

  describe("pull_request_upload_asset", () => {
    const makeSolidPng = (width: number, height: number, r: number, g: number, b: number) => {
      const rgb = new Uint8Array(width * height * 3);
      for (let i = 0; i < rgb.length; i += 3) {
        rgb[i] = r;
        rgb[i + 1] = g;
        rgb[i + 2] = b;
      }
      return encodePngRgb({ width, height, rgb });
    };

    const pixelAt = (
      img: { readonly width: number; readonly rgb: Uint8Array },
      x: number,
      y: number,
    ) => {
      const i = (y * img.width + x) * 3;
      return [img.rgb[i]!, img.rgb[i + 1]!, img.rgb[i + 2]!] as const;
    };

    it.effect("uploads plain paths directly without preprocessing", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plain-upload-" });
          const onePath = path.join(dir, "one.png");
          const twoPath = path.join(dir, "two.png");
          yield* fs.writeFile(onePath, makeSolidPng(8, 8, 10, 20, 30));
          yield* fs.writeFile(twoPath, makeSolidPng(8, 8, 40, 50, 60));
          const realOne = yield* fs.realPath(onePath);
          const realTwo = yield* fs.realPath(twoPath);

          const receivedPaths: Array<ReadonlyArray<string>> = [];
          const harness = yield* makeHarness({
            pullRequests: {
              uploadAssets: (input) => {
                receivedPaths.push(input.paths);
                return Effect.succeed(
                  input.paths.map((p) => ({
                    path: p,
                    name: p.split("/").at(-1)!,
                    mimeType: "image/png",
                    url: `https://github.com/user-attachments/assets/${p.split("/").at(-1)!}`,
                    markdown: `![${p.split("/").at(-1)!}](https://github.com/user-attachments/assets/${p.split("/").at(-1)!})`,
                  })),
                );
              },
            },
          });

          const result = yield* harness.call("pull_request_upload_asset", {
            paths: [onePath, twoPath],
          });

          expect(receivedPaths).toEqual([[realOne, realTwo]]);
          expect(result.note).toBeUndefined();
          expect(result.assets.map((asset) => asset.path)).toEqual([onePath, twoPath]);
        }),
      ),
    );

    it.effect(
      "stitches two PNGs side by side with default Before/After labels and cleans up temp file",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stitch-test-" });
            const leftPath = path.join(dir, "left.png");
            const rightPath = path.join(dir, "right.png");
            yield* fs.writeFile(leftPath, makeSolidPng(200, 120, 220, 40, 40));
            yield* fs.writeFile(rightPath, makeSolidPng(200, 120, 40, 180, 90));

            let uploadedTempPath = "";
            let stitchedBytes: Uint8Array | undefined;
            const harness = yield* makeHarness({
              pullRequests: {
                uploadAssets: (input) =>
                  Effect.gen(function* () {
                    expect(input.paths).toHaveLength(1);
                    uploadedTempPath = input.paths[0]!;
                    stitchedBytes = yield* fs.readFile(uploadedTempPath).pipe(Effect.orDie);
                    const name = path.basename(uploadedTempPath);
                    return [
                      {
                        path: uploadedTempPath,
                        name,
                        mimeType: "image/png",
                        url: "https://github.com/user-attachments/assets/stitched-1",
                        markdown: `![${name}](https://github.com/user-attachments/assets/stitched-1)`,
                      },
                    ];
                  }),
              },
            });

            const result = yield* harness.call("pull_request_upload_asset", {
              paths: [leftPath, rightPath],
              stitch: { name: "toolbar-before-after" },
            });

            expect(result.assets).toHaveLength(1);
            expect(result.assets[0]!.name).toBe("toolbar-before-after.png");
            expect(result.assets[0]!.path).toBe("toolbar-before-after.png");
            // Temp stitched output should be cleaned up once the scoped call finishes.
            expect(yield* fs.exists(uploadedTempPath)).toBe(false);

            const decoded = decodePngRgb(stitchedBytes!, "stitched");
            expect(decoded.ok).toBe(true);
            if (!decoded.ok) return;
            const img = decoded.image;
            // 200 + 200 + 16 * 3 = 448 wide; scale = 2 => headerH = 7*2 + 24 = 38; height = 38 + 120 + 32 = 190
            expect(img.width).toBe(448);
            expect(img.height).toBe(190);
            // Background corner is dark zinc (24, 24, 27).
            expect(pixelAt(img, 0, 0)).toEqual([24, 24, 27]);
            // Left panel center is red; right panel center is green.
            expect(pixelAt(img, 16 + 100, 38 + 16 + 60)).toEqual([220, 40, 40]);
            expect(pixelAt(img, 16 + 200 + 16 + 100, 38 + 16 + 60)).toEqual([40, 180, 90]);
            // Both header regions contain bright label pixels (244, 244, 245).
            const hasLabelPixels = (xStart: number, xEnd: number) => {
              for (let y = 0; y < 38; y += 1) {
                for (let x = xStart; x < xEnd; x += 1) {
                  const [r, g, b] = pixelAt(img, x, y);
                  if (r === 244 && g === 244 && b === 245) return true;
                }
              }
              return false;
            };
            expect(hasLabelPixels(16, 216)).toBe(true);
            expect(hasLabelPixels(232, 432)).toBe(true);
          }),
        ),
    );

    it.effect("stitches 3 differently sized PNGs and respects maxWidth", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stitch3-test-" });
          const p1 = path.join(dir, "step1.png");
          const p2 = path.join(dir, "step2.png");
          const p3 = path.join(dir, "step3.png");
          yield* fs.writeFile(p1, makeSolidPng(400, 400, 200, 10, 10));
          yield* fs.writeFile(p2, makeSolidPng(400, 200, 10, 200, 10));
          yield* fs.writeFile(p3, makeSolidPng(400, 200, 10, 10, 200));

          let stitchedBytes: Uint8Array | undefined;
          const harness = yield* makeHarness({
            pullRequests: {
              uploadAssets: (input) =>
                Effect.gen(function* () {
                  stitchedBytes = yield* fs.readFile(input.paths[0]!).pipe(Effect.orDie);
                  const name = path.basename(input.paths[0]!);
                  return [
                    {
                      path: input.paths[0]!,
                      name,
                      mimeType: "image/png",
                      url: "https://github.com/user-attachments/assets/stitched-3",
                      markdown: `![${name}](https://github.com/user-attachments/assets/stitched-3)`,
                    },
                  ];
                }),
            },
          });

          const result = yield* harness.call("pull_request_upload_asset", {
            paths: [p1, p2, p3],
            stitch: { labels: ["Step 1", "Step 2", "Step 3"], maxWidth: 600, gap: 10 },
          });
          expect(result.assets[0]!.name).toBe("comparison.png");

          const decoded = decodePngRgb(stitchedBytes!, "stitched3");
          expect(decoded.ok).toBe(true);
          if (!decoded.ok) return;
          expect(decoded.image.width).toBeLessThanOrEqual(600);
          expect(decoded.image.width).toBeGreaterThan(550);
        }),
      ),
    );

    it.effect("rejects invalid stitch and video option combinations", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const tooFew = yield* harness
          .call("pull_request_upload_asset", { paths: ["/tmp/only-one.png"], stitch: {} })
          .pipe(Effect.flip);
        expect(tooFew.message).toContain("at least 2 image paths");

        const badLabels = yield* harness
          .call("pull_request_upload_asset", {
            paths: ["/tmp/a.png", "/tmp/b.png"],
            stitch: { labels: ["Only One"] },
          })
          .pipe(Effect.flip);
        expect(badLabels.message).toContain("same number of entries");

        const combined = yield* harness
          .call("pull_request_upload_asset", {
            paths: ["/tmp/a.png", "/tmp/b.png"],
            stitch: {},
            normalizeVideo: true,
          })
          .pipe(Effect.flip);
        expect(combined.message).toContain("cannot be combined");

        const badRange = yield* harness
          .call("pull_request_upload_asset", {
            paths: ["/tmp/clip.mov"],
            trimStartSec: 5,
            trimEndSec: 5,
          })
          .pipe(Effect.flip);
        expect(badRange.message).toContain("trimEndSec must be greater than trimStartSec");

        const noVideos = yield* harness
          .call("pull_request_upload_asset", {
            paths: ["/tmp/shot.png"],
            trimStartSec: 1,
          })
          .pipe(Effect.flip);
        expect(noVideos.message).toContain("at least one video file");

        for (const badName of ["../evil.png", "dir/out.png", ".png"]) {
          const invalidName = yield* harness
            .call("pull_request_upload_asset", {
              paths: ["/tmp/a.png", "/tmp/b.png"],
              stitch: { name: badName },
            })
            .pipe(Effect.flip);
          expect(invalidName.message).toContain("Invalid stitch.name");
        }
      }),
    );

    it("decodes RGBA PNGs with Up, Average, and Paeth scanline filters and composites alpha over zinc bg", () => {
      const makeChunk = (type: string, payload: Uint8Array) => {
        const buf = new Uint8Array(12 + payload.length);
        const view = new DataView(buf.buffer);
        view.setUint32(0, payload.length, false);
        buf.set(new TextEncoder().encode(type), 4);
        buf.set(payload, 8);
        view.setUint32(
          8 + payload.length,
          NodeZlib.crc32(buf.subarray(4, 8 + payload.length)),
          false,
        );
        return buf;
      };
      // 2x4 RGBA image: row0 None (opaque red), row1 Up (same), row2 Avg, row3 Paeth (transparent -> bg)
      const ihdr = new Uint8Array(13);
      const ihdrView = new DataView(ihdr.buffer);
      ihdrView.setUint32(0, 2, false);
      ihdrView.setUint32(4, 4, false);
      ihdr[8] = 8;
      ihdr[9] = 6; // RGBA
      // Filter 0 (None), 2 (Up), 3 (Avg: px0 alpha 127, px1 alpha 255), 4 (Paeth: alpha 0).
      const raw = new Uint8Array([
        0, 200, 40, 20, 255, 200, 40, 20, 255, 2, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0,
        64, 4, 156, 236, 246, 129, 0, 0, 0, 129,
      ]);
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makeChunk("IHDR", ihdr),
        makeChunk("IDAT", NodeZlib.deflateSync(raw)),
        makeChunk("IEND", new Uint8Array(0)),
      ]);
      const decoded = decodePngRgb(png, "rgba.png");
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(pixelAt(decoded.image, 0, 0)).toEqual([200, 40, 20]);
      expect(pixelAt(decoded.image, 1, 1)).toEqual([200, 40, 20]);
      expect(pixelAt(decoded.image, 0, 2)).toEqual([61, 22, 18]);
      expect(pixelAt(decoded.image, 1, 2)).toEqual([150, 30, 15]);
      // Fully transparent pixels composite onto dark zinc background (24, 24, 27).
      expect(pixelAt(decoded.image, 0, 3)).toEqual([24, 24, 27]);
      expect(pixelAt(decoded.image, 1, 3)).toEqual([24, 24, 27]);
    });

    it.effect("trims and normalizes video via ffmpeg while keeping non-video files untouched", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-video-test-" });
          const imagePath = path.join(dir, "shot.png");
          const videoPath = path.join(dir, "demo.mov");
          yield* fs.writeFile(imagePath, makeSolidPng(20, 20, 10, 20, 30));
          yield* fs.writeFile(videoPath, new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70]));

          let mockExitCode = 0;
          let mockStdout = "frame=120\nprogress=end\n";
          let mockStderr = "";
          const spawnedArgs: Array<ReadonlyArray<string>> = [];
          const mockSpawner = ChildProcessSpawner.make((command) => {
            const std = command as {
              readonly command: string;
              readonly args: ReadonlyArray<string>;
            };
            spawnedArgs.push([std.command, ...std.args]);
            const outPath = std.args.at(-1)!;
            const writeOut =
              mockExitCode === 0
                ? fs.writeFile(outPath, new Uint8Array([1, 2, 3, 4]))
                : Effect.void;
            return writeOut.pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(mockExitCode)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(mockExitCode),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: mockStdout
                    ? Stream.make(new TextEncoder().encode(mockStdout))
                    : Stream.empty,
                  stderr: mockStderr
                    ? Stream.make(new TextEncoder().encode(mockStderr))
                    : Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            );
          });

          let receivedPaths: ReadonlyArray<string> = [];
          const harness = yield* makeHarness({
            spawner: mockSpawner,
            pullRequests: {
              uploadAssets: (input) => {
                receivedPaths = input.paths;
                return Effect.succeed(
                  input.paths.map((p) => {
                    const name = path.basename(p);
                    const isMp4 = name.endsWith(".mp4");
                    const url = `https://github.com/user-attachments/assets/${name}`;
                    return {
                      path: p,
                      name,
                      mimeType: isMp4 ? "video/mp4" : "image/png",
                      url,
                      markdown: isMp4 ? url : `![${name}](${url})`,
                    };
                  }),
                );
              },
            },
          });

          const result = yield* harness.call("pull_request_upload_asset", {
            paths: [imagePath, videoPath],
            trimStartSec: 1.5,
            trimEndSec: 6.5,
            fps: 24,
          });

          const realImagePath = yield* fs.realPath(imagePath);
          const realVideoPath = yield* fs.realPath(videoPath);

          expect(spawnedArgs).toHaveLength(1);
          expect(spawnedArgs[0]![0]).toBe("ffmpeg");
          expect(spawnedArgs[0]).toEqual(
            expect.arrayContaining([
              "-protocol_whitelist",
              "file",
              "-format_whitelist",
              "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
              "-i",
              realVideoPath,
              "-ss",
              "1.5",
              "-t",
              "5",
              "-vf",
              "fps=24,scale=trunc(iw/2)*2:trunc(ih/2)*2",
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              "-movflags",
              "+faststart",
              "-progress",
              "pipe:1",
            ]),
          );
          expect(receivedPaths[0]).toBe(realImagePath);
          expect(path.basename(receivedPaths[1]!)).toBe("demo.mp4");
          expect(yield* fs.exists(receivedPaths[1]!)).toBe(false);
          expect(result.note).toBeUndefined();
          expect(result.assets.map((asset) => ({ path: asset.path, name: asset.name }))).toEqual([
            { path: imagePath, name: "shot.png" },
            { path: videoPath, name: "demo.mp4" },
          ]);

          // 0-frame MP4 (e.g. trimStartSec past duration) is rejected instead of uploaded.
          mockStdout = "frame=0\nprogress=end\n";
          const emptyErr = yield* harness
            .call("pull_request_upload_asset", { paths: [videoPath], trimStartSec: 99 })
            .pipe(Effect.flip);
          expect(emptyErr.message).toContain("0 frames");

          // Non-zero ffmpeg exit surfaces stderr clearly.
          mockExitCode = 1;
          mockStderr = "Invalid data found when processing input";
          const exitErr = yield* harness
            .call("pull_request_upload_asset", { paths: [videoPath], normalizeVideo: true })
            .pipe(Effect.flip);
          expect(exitErr.message).toContain("Invalid data found");
        }),
      ),
    );

    it.effect(
      "falls back with a note when normalizeVideo is set without ffmpeg, but fails when trimming without ffmpeg",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-noffmpeg-test-" });
            const videoPath = path.join(dir, "capture.mov");
            yield* fs.writeFile(videoPath, new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70]));

            const missingFfmpegSpawner = ChildProcessSpawner.make(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  description: "spawn ffmpeg ENOENT",
                }),
              ),
            );

            let uploadedPaths: ReadonlyArray<string> = [];
            const harness = yield* makeHarness({
              spawner: missingFfmpegSpawner,
              pullRequests: {
                uploadAssets: (input) => {
                  uploadedPaths = input.paths;
                  return Effect.succeed([
                    {
                      path: input.paths[0]!,
                      name: "capture.mov",
                      mimeType: "video/quicktime",
                      url: "https://github.com/user-attachments/assets/orig-mov",
                      markdown: "https://github.com/user-attachments/assets/orig-mov",
                    },
                  ]);
                },
              },
            });

            const realVideoPath = yield* fs.realPath(videoPath);
            const normalized = yield* harness.call("pull_request_upload_asset", {
              paths: [videoPath],
              normalizeVideo: true,
            });
            expect(uploadedPaths).toEqual([realVideoPath]);
            expect(normalized.note).toContain("ffmpeg was not found");

            const trimError = yield* harness
              .call("pull_request_upload_asset", {
                paths: [videoPath],
                trimStartSec: 1,
              })
              .pipe(Effect.flip);
            expect(trimError.message).toContain("ffmpeg was not found");
          }),
        ),
    );

    it.effect(
      "enforces canonical root allowlist, blocks non-raster stitch inputs, passes image format_whitelist, and bounds transcoded PNG reads",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-asset-sec-" });
            const validPng = path.join(dir, "ok.png");
            const validJpg = path.join(dir, "photo.jpg");
            const pdfPath = path.join(dir, "secret.pdf");
            const disguisedPdfPath = path.join(dir, "disguised.jpg");
            yield* fs.writeFile(validPng, makeSolidPng(16, 16, 10, 20, 30));
            yield* fs.writeFile(validJpg, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
            yield* fs.writeFile(pdfPath, new TextEncoder().encode("%PDF-1.7\n"));
            yield* fs.writeFile(disguisedPdfPath, new TextEncoder().encode("%PDF-1.7\n"));

            // Existing host file outside project cwd (/workspace/project), attachmentsDir, and os.tmpdir().
            const outsideHostFile = path.resolve(import.meta.filename);
            const spawnedCommands: Array<ReadonlyArray<string>> = [];
            let transcodeOutputMode: "valid" | "oversized" = "valid";
            const mockSpawner = ChildProcessSpawner.make((command) => {
              const std = command as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
              };
              spawnedCommands.push([std.command, ...std.args]);
              const outPath = std.args.at(-1)!;
              const writeOut =
                transcodeOutputMode === "oversized"
                  ? fs
                      .writeFile(outPath, new Uint8Array(0))
                      .pipe(Effect.andThen(fs.truncate(outPath, 50 * 1024 * 1024 + 1)))
                  : fs.writeFile(outPath, makeSolidPng(16, 16, 40, 80, 120));
              return writeOut.pipe(
                Effect.as(
                  ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(1),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    exitStatus: Effect.succeed({
                      _tag: "Exited",
                      code: ChildProcessSpawner.ExitCode(0),
                    }),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    unref: Effect.succeed(Effect.void),
                    stdin: Sink.drain,
                    stdout: Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                  }),
                ),
              );
            });

            let uploadCalls = 0;
            const harness = yield* makeHarness({
              spawner: mockSpawner,
              pullRequests: {
                uploadAssets: (input) => {
                  uploadCalls += 1;
                  return Effect.succeed(
                    input.paths.map((p) => ({
                      path: p,
                      name: path.basename(p),
                      mimeType: "image/png",
                      url: "https://github.com/user-attachments/assets/ok",
                      markdown: "![ok](https://github.com/user-attachments/assets/ok)",
                    })),
                  );
                },
              },
            });

            // 1. Out-of-root host file is rejected in passthrough, stitch, and video modes.
            const outsidePassthrough = yield* harness
              .call("pull_request_upload_asset", { paths: [outsideHostFile] })
              .pipe(Effect.flip);
            expect(outsidePassthrough.message).toContain("outside allowed");

            const outsideStitch = yield* harness
              .call("pull_request_upload_asset", {
                paths: [outsideHostFile, validPng],
                stitch: {},
              })
              .pipe(Effect.flip);
            expect(outsideStitch.message).toContain("outside allowed");

            if (symlinksSupported) {
              const symlinkPng = path.join(dir, "escape.png");
              const symlinkMov = path.join(dir, "escape.mov");
              const symlinkPdf = path.join(dir, "masked.png");
              yield* fs.symlink(outsideHostFile, symlinkPng);
              yield* fs.symlink(outsideHostFile, symlinkMov);
              yield* fs.symlink(pdfPath, symlinkPdf);

              const symPassthrough = yield* harness
                .call("pull_request_upload_asset", { paths: [symlinkPng] })
                .pipe(Effect.flip);
              expect(symPassthrough.message).toContain("outside allowed");

              const symStitch = yield* harness
                .call("pull_request_upload_asset", { paths: [symlinkPng, validPng], stitch: {} })
                .pipe(Effect.flip);
              expect(symStitch.message).toContain("outside allowed");

              const symVideo = yield* harness
                .call("pull_request_upload_asset", { paths: [symlinkMov], normalizeVideo: true })
                .pipe(Effect.flip);
              expect(symVideo.message).toContain("outside allowed");

              // Symlink inside tmpdir with .png name pointing to .pdf is rejected via canonical extension.
              const symPdfStitch = yield* harness
                .call("pull_request_upload_asset", { paths: [symlinkPdf, validPng], stitch: {} })
                .pipe(Effect.flip);
              expect(symPdfStitch.message).toContain("Unsupported image format for stitching");
            }

            // 2. Non-raster extension (.pdf), disguised PDF (.jpg with %PDF header), and UNC path are rejected before spawning tools.
            const pdfStitch = yield* harness
              .call("pull_request_upload_asset", { paths: [pdfPath, validPng], stitch: {} })
              .pipe(Effect.flip);
            expect(pdfStitch.message).toContain("Unsupported image format for stitching");

            const disguisedPdfStitch = yield* harness
              .call("pull_request_upload_asset", {
                paths: [disguisedPdfPath, validPng],
                stitch: {},
              })
              .pipe(Effect.flip);
            expect(disguisedPdfStitch.message).toContain("supported raster image header");

            const uncPath = yield* harness
              .call("pull_request_upload_asset", { paths: ["//attacker/share/shot.png"] })
              .pipe(Effect.flip);
            expect(uncPath.message).toContain("outside allowed");

            expect(spawnedCommands).toHaveLength(0);
            expect(uploadCalls).toBe(0);

            // 3. > 16 paths rejected by tool schema.
            const tooMany = yield* harness
              .call("pull_request_upload_asset", {
                paths: Array.from({ length: 17 }, () => validPng),
              })
              .pipe(Effect.flip);
            expect(tooMany.message).toContain("at most 16");

            // 4. Image transcode passes -protocol_whitelist file and -format_whitelist without image2.
            const realValidJpg = yield* fs.realPath(validJpg);
            yield* harness.call("pull_request_upload_asset", {
              paths: [validPng, validJpg],
              stitch: {},
            });
            expect(spawnedCommands).toHaveLength(1);
            expect(spawnedCommands[0]![0]).toBe("ffmpeg");
            expect(spawnedCommands[0]).toEqual(
              expect.arrayContaining([
                "-protocol_whitelist",
                "file",
                "-format_whitelist",
                "png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,gif",
                "-i",
                realValidJpg,
              ]),
            );
            expect(spawnedCommands[0]).not.toContain("-pattern_type");

            // 5. Oversized transcoded PNG (> 50 MiB) is rejected via stat before readFile.
            transcodeOutputMode = "oversized";
            const oversizedErr = yield* harness
              .call("pull_request_upload_asset", { paths: [validPng, validJpg], stitch: {} })
              .pipe(Effect.flip);
            expect(oversizedErr.message).toContain("is too large");

            // 6. Cumulative pixel budget across multiple stitched panels prevents memory amplification.
            const largePng = path.join(dir, "large.png");
            yield* fs.writeFile(largePng, makeSolidPng(4_500, 4_500, 10, 20, 30));
            const cumulativeErr = yield* harness
              .call("pull_request_upload_asset", {
                paths: [largePng, largePng, largePng],
                stitch: {},
              })
              .pipe(Effect.flip);
            expect(cumulativeErr.message).toContain("pixel budget");
          }),
        ),
    );

    it("rejects PNG dimension, pixel-count, and decompressed-byte DoS payloads before inflateSync", () => {
      const makeFakeIhdrPng = (
        width: number,
        height: number,
        bitDepth: number,
        colorType: number,
      ) => {
        const ihdr = new Uint8Array(13);
        const view = new DataView(ihdr.buffer);
        view.setUint32(0, width, false);
        view.setUint32(4, height, false);
        ihdr[8] = bitDepth;
        ihdr[9] = colorType;
        const chunk = (type: string, payload: Uint8Array) => {
          const buf = new Uint8Array(12 + payload.length);
          const dv = new DataView(buf.buffer);
          dv.setUint32(0, payload.length, false);
          buf.set(new TextEncoder().encode(type), 4);
          buf.set(payload, 8);
          dv.setUint32(8 + payload.length, NodeZlib.crc32(buf.subarray(4, 8 + payload.length)));
          return buf;
        };
        // Empty/invalid IDAT proves rejection happens before inflateSync.
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          chunk("IHDR", ihdr),
          chunk("IDAT", new Uint8Array([0x00])),
          chunk("IEND", new Uint8Array(0)),
        ]);
      };

      const wide = decodePngRgb(makeFakeIhdrPng(16_385, 1, 8, 2), "wide.png");
      expect(wide.ok).toBe(false);
      if (!wide.ok) expect(wide.detail).toContain("Unsupported PNG dimensions");

      const tall = decodePngRgb(makeFakeIhdrPng(1, 16_385, 8, 2), "tall.png");
      expect(tall.ok).toBe(false);
      if (!tall.ok) expect(tall.detail).toContain("Unsupported PNG dimensions");

      const tooManyPixels = decodePngRgb(makeFakeIhdrPng(5_001, 5_001, 8, 2), "pixels.png");
      expect(tooManyPixels.ok).toBe(false);
      if (!tooManyPixels.ok) expect(tooManyPixels.detail).toContain("Unsupported PNG dimensions");

      // 16-bit RGBA 5000x4000 = 20M pixels (<= 25M), but 160MB decompressed (> 100MB cap).
      const tooManyBytes = decodePngRgb(makeFakeIhdrPng(5_000, 4_000, 16, 6), "bomb.png");
      expect(tooManyBytes.ok).toBe(false);
      if (!tooManyBytes.ok) expect(tooManyBytes.detail).toContain("Decompressed PNG size");
    });
  });
});
