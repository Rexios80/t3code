// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recursive directory copy needs Node's verbatimSymlinks and preserveTimestamps.
import * as NodeFSP from "node:fs/promises";

import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

const GIT_PROBE_TIMEOUT_MS = 10_000;
const AGENTS_EXCLUDE_LINE = /^\/?\.agents\/?\r?$/m;

class WorktreeBootstrapCopyError extends Schema.TaggedError<WorktreeBootstrapCopyError>()(
  "WorktreeBootstrapCopyError",
  {
    source: Schema.String,
    destination: Schema.String,
    cause: Schema.Defect(),
  },
) {}

interface WorktreeBootstrapInput {
  /** Root of the parent checkout being branched from. */
  readonly parentDir: string;
  readonly worktreeDir: string;
  readonly commonDir: string | null;
}

const catchNonInterrupt =
  (message: string, context: Record<string, unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | void, never, R> =>
    effect.pipe(
      Effect.catch((error) => Effect.logDebug(message, { ...context, error })),
      Effect.catchDefect((defect) => Effect.logDebug(message, { ...context, defect })),
    );

export const makeWorktreeBootstrapper = Effect.fn("makeWorktreeBootstrapper")(function* (input: {
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cloneDirectory = yield* CheckoutCloner.CheckoutCloner;
  const excludeLocks = yield* KeyedLock.make<string>();

  const lstatOrNull = (target: string) =>
    fileSystem.lstat(target).pipe(Effect.orElseSucceed(() => null));

  const isRealFile = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info?.type === "File"));

  const isRealDirectory = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info?.type === "Directory"));

  const pathExistsNoFollow = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info !== null));

  // Uninterruptible so cancellation waits for the underlying kernel copy to stop writing.
  const copyDirectoryPreservingSymlinks = (source: string, destination: string) =>
    Effect.tryPromise({
      try: () =>
        NodeFSP.cp(source, destination, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        }),
      catch: (cause) => new WorktreeBootstrapCopyError({ source, destination, cause }),
    }).pipe(Effect.uninterruptible);

  const cloneOrCopyDirectory = Effect.fn("WorktreeBootstrap.cloneOrCopyDirectory")(function* (
    source: string,
    destination: string,
  ) {
    if (cloneDirectory !== undefined) {
      const cloned = yield* cloneDirectory(source, destination).pipe(
        Effect.uninterruptible,
        Effect.as(true),
        Effect.catch(() =>
          fileSystem
            .remove(destination, { recursive: true, force: true })
            .pipe(Effect.ignore, Effect.as(false)),
        ),
      );
      if (cloned) return;
    }

    yield* copyDirectoryPreservingSymlinks(source, destination).pipe(
      Effect.onError(() =>
        fileSystem.remove(destination, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  const ensureAgentsExcluded = Effect.fn("WorktreeBootstrap.ensureAgentsExcluded")(function* (
    commonDir: string,
  ) {
    yield* excludeLocks.withLock(
      commonDir,
      Effect.gen(function* () {
        const infoDir = path.join(commonDir, "info");
        const excludeFile = path.join(infoDir, "exclude");
        const existingInfo = yield* lstatOrNull(excludeFile);
        if (existingInfo !== null && existingInfo.type !== "File") return;
        const existing =
          existingInfo === null
            ? ""
            : yield* fileSystem.readFileString(excludeFile).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "NotFound",
                  () => Effect.succeed(""),
                ),
              );
        if (AGENTS_EXCLUDE_LINE.test(existing)) return;
        yield* fileSystem.makeDirectory(infoDir, { recursive: true });
        const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        yield* fileSystem.writeFileString(excludeFile, `${prefix}/.agents/\n`, { flag: "a" });
      }),
    );
  });

  const copyIgnoredEnv = Effect.fn("WorktreeBootstrap.copyIgnoredEnv")(function* (
    parentDir: string,
    worktreeDir: string,
  ) {
    const parentEnv = path.join(parentDir, ".env");
    const worktreeEnv = path.join(worktreeDir, ".env");
    if (!(yield* isRealFile(parentEnv)) || (yield* pathExistsNoFollow(worktreeEnv))) return;

    const [ignored, trackedInParent] = yield* Effect.all(
      [
        input.execute({
          operation: "WorktreeBootstrap.checkIgnoredEnv",
          cwd: worktreeDir,
          args: ["check-ignore", "-q", "--", ".env"],
          allowNonZeroExit: true,
          timeoutMs: GIT_PROBE_TIMEOUT_MS,
        }),
        input.execute({
          operation: "WorktreeBootstrap.checkParentTrackedEnv",
          cwd: parentDir,
          args: ["ls-files", "--", ".env"],
          allowNonZeroExit: true,
          timeoutMs: GIT_PROBE_TIMEOUT_MS,
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (
      ignored.exitCode !== 0 ||
      trackedInParent.exitCode !== 0 ||
      trackedInParent.stdout.trim() !== ""
    ) {
      return;
    }

    yield* fileSystem.copyFile(parentEnv, worktreeEnv);
  });

  const copyUntrackedAgents = Effect.fn("WorktreeBootstrap.copyUntrackedAgents")(function* (
    parentDir: string,
    worktreeDir: string,
    commonDir: string | null,
  ) {
    const parentAgents = path.join(parentDir, ".agents");
    const worktreeAgents = path.join(worktreeDir, ".agents");
    if (!(yield* isRealDirectory(parentAgents)) || (yield* pathExistsNoFollow(worktreeAgents))) {
      return;
    }

    // Skip when tracked in either checkout so branching off an older commit never excludes tracked files.
    const [trackedInWorktree, trackedInParent] = yield* Effect.all(
      [
        input.execute({
          operation: "WorktreeBootstrap.checkTrackedAgents",
          cwd: worktreeDir,
          args: ["ls-files", "--", ".agents"],
          allowNonZeroExit: true,
          timeoutMs: GIT_PROBE_TIMEOUT_MS,
        }),
        input.execute({
          operation: "WorktreeBootstrap.checkParentTrackedAgents",
          cwd: parentDir,
          args: ["ls-files", "--", ".agents"],
          allowNonZeroExit: true,
          timeoutMs: GIT_PROBE_TIMEOUT_MS,
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (
      trackedInWorktree.exitCode !== 0 ||
      trackedInWorktree.stdout.trim() !== "" ||
      trackedInParent.exitCode !== 0 ||
      trackedInParent.stdout.trim() !== ""
    ) {
      return;
    }

    if (commonDir !== null) {
      const alreadyIgnored = yield* input.execute({
        operation: "WorktreeBootstrap.checkIgnoredAgents",
        cwd: worktreeDir,
        args: ["check-ignore", "-q", "--", ".agents/"],
        allowNonZeroExit: true,
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
      });
      if (alreadyIgnored.exitCode !== 0) {
        yield* ensureAgentsExcluded(commonDir);
      }
    }

    yield* cloneOrCopyDirectory(parentAgents, worktreeAgents);
  });

  const bootstrap = Effect.fn("WorktreeBootstrap.bootstrap")(function* (
    bootstrapInput: WorktreeBootstrapInput,
  ) {
    const worktreeDir = yield* fileSystem
      .realPath(bootstrapInput.worktreeDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(bootstrapInput.worktreeDir)));
    const rawCommonDir = bootstrapInput.commonDir;
    const commonDir =
      rawCommonDir === null
        ? null
        : yield* fileSystem
            .realPath(rawCommonDir)
            .pipe(Effect.orElseSucceed(() => path.resolve(rawCommonDir)));
    const parentDir = yield* fileSystem
      .realPath(bootstrapInput.parentDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(bootstrapInput.parentDir)));
    // Ignore bare repositories and no-op self-copies.
    if (parentDir === worktreeDir || (commonDir !== null && parentDir === commonDir)) {
      return;
    }

    yield* Effect.all(
      [
        copyIgnoredEnv(parentDir, worktreeDir).pipe(
          catchNonInterrupt("WorktreeBootstrap.copyIgnoredEnv failed", {
            parentDir,
            worktreeDir,
          }),
        ),
        copyUntrackedAgents(parentDir, worktreeDir, commonDir).pipe(
          catchNonInterrupt("WorktreeBootstrap.copyUntrackedAgents failed", {
            parentDir,
            worktreeDir,
          }),
        ),
      ],
      { concurrency: "unbounded" },
    );
  });

  return {
    bootstrap,
  };
});
