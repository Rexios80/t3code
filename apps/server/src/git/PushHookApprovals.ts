// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous key hashing keeps PushHookApprovals.layerMemory dependency-free.
import * as NodeCrypto from "node:crypto";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const PUSH_HOOK_APPROVALS_FILE = "push-hook-approvals.json";
const MAX_APPROVED_DIGESTS = 256;

const PersistedPushHookApprovalsJson = Schema.fromJsonString(
  Schema.Struct({ digests: Schema.Array(Schema.String) }),
);
const decodePersisted = Schema.decodeUnknownEffect(PersistedPushHookApprovalsJson);
const encodePersisted = Schema.encodeSync(PersistedPushHookApprovalsJson);

interface PushHookApprovalInput {
  readonly repoRoot: string;
  readonly digest: string;
  /**
   * When true, the resolved hook lives under global/system `core.hooksPath` outside the repo,
   * so its approval is keyed globally by its digest (which already binds hookPath + sha256).
   */
  readonly global?: boolean | undefined;
}

const approvalKey = (repoRoot: string, digest: string) =>
  NodeCrypto.createHash("sha256").update(`${repoRoot}\0${digest}`).digest("hex");

const globalApprovalKey = (digest: string) =>
  NodeCrypto.createHash("sha256").update(`\0global\0${digest}`).digest("hex");

/**
 * Push-hook digests a person has approved in T3 Code's UI, persisted across calls, threads,
 * worktrees, and restarts. Repo-local hooks are scoped per repository; hooks under a global
 * `core.hooksPath` outside the repo are keyed globally by `(hookPath, sha256)`. Any edit to a
 * covered hook file or configured command produces a new digest and prompts again.
 */
export class PushHookApprovals extends Context.Service<
  PushHookApprovals,
  {
    readonly isApproved: (input: PushHookApprovalInput) => Effect.Effect<boolean>;
    readonly approve: (input: PushHookApprovalInput) => Effect.Effect<void>;
  }
>()("t3/git/PushHookApprovals") {}

const makeStore = Effect.fn("PushHookApprovals.makeStore")(function* (
  initial: ReadonlySet<string>,
  options?: {
    readonly canonicalizeRepoRoot?: (repoRoot: string) => Effect.Effect<string>;
    readonly persist?: (digests: ReadonlyArray<string>) => Effect.Effect<void>;
  },
) {
  const approved = yield* Ref.make<ReadonlySet<string>>(initial);
  const persistLock = yield* Semaphore.make(1);
  const canonicalize =
    options?.canonicalizeRepoRoot ?? ((repoRoot: string) => Effect.succeed(repoRoot));
  const repoKeyOf = (input: PushHookApprovalInput) =>
    Effect.map(canonicalize(input.repoRoot), (repoRoot) => approvalKey(repoRoot, input.digest));

  return PushHookApprovals.of({
    isApproved: Effect.fn("PushHookApprovals.isApproved")(function* (input) {
      const current = yield* Ref.get(approved);
      if (input.global === true && current.has(globalApprovalKey(input.digest))) {
        return true;
      }
      const key = yield* repoKeyOf(input);
      return current.has(key);
    }),
    approve: Effect.fn("PushHookApprovals.approve")(function* (input) {
      const key = input.global === true ? globalApprovalKey(input.digest) : yield* repoKeyOf(input);
      yield* persistLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(approved);
          if (current.has(key)) return;
          const next = new Set([...current, key].slice(-MAX_APPROVED_DIGESTS));
          yield* Ref.set(approved, next);
          if (options?.persist !== undefined) {
            yield* options.persist([...next]);
          }
        }),
      );
    }),
  });
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, PUSH_HOOK_APPROVALS_FILE);

  const initial = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodePersisted),
    Effect.map((persisted) => new Set(persisted.digests.slice(-MAX_APPROVED_DIGESTS))),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(new Set<string>()),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Failed to load approved push hook digests; starting empty.", {
        errorTag: error._tag,
      }).pipe(Effect.as(new Set<string>())),
    ),
  );

  return yield* makeStore(initial, {
    canonicalizeRepoRoot: (repoRoot) =>
      fileSystem.realPath(repoRoot).pipe(Effect.orElseSucceed(() => path.resolve(repoRoot))),
    persist: (digests) =>
      writeFileStringAtomically({
        filePath,
        contents: `${encodePersisted({ digests })}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((error) =>
          Effect.logWarning("Failed to persist approved push hook digests.", {
            errorTag: error._tag,
          }),
        ),
      ),
  });
});

export const layer = Layer.effect(PushHookApprovals, make);

export const layerMemory = Layer.effect(PushHookApprovals, makeStore(new Set()));
