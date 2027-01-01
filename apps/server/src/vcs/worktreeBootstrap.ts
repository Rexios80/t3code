// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recursive directory copy needs Node's verbatimSymlinks and preserveTimestamps.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isAbsolutePath } from "@t3tools/shared/path";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { parse as parseYaml } from "yaml";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { unsetInheritedRepositoryEnv } from "./VcsProcess.ts";

const GIT_PROBE_TIMEOUT_MS = 10_000;
const COW_CLONE_TIMEOUT = Duration.seconds(60);
const OFFLINE_INSTALL_TIMEOUT = Duration.seconds(90);
const MAX_PACKAGE_JSON_BYTES = 512 * 1024;
const MAX_PUBSPEC_BYTES = 256 * 1024;
const MAX_SPM_REWRITE_BYTES = 8 * 1024 * 1024;
const MAX_NESTED_PUB_PACKAGES = 8;
const MAX_PUB_WORKSPACE_MEMBERS = 32;
const MAX_CONCURRENT_BACKGROUND_BOOTSTRAPS = 2;

const SKIPPED_SCAN_DIRS = new Set(["node_modules", "build", ".git", ".dart_tool"]);
const UNTRUSTED_NODE_CONFIG_FILES = [
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "yarn.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "bunfig.toml",
] as const;
const FLUTTER_GENERATED_FILES = [".flutter-plugins", ".flutter-plugins-dependencies"] as const;
const AGENTS_EXCLUDE_LINE = /^\/?\.agents\/?\r?$/m;
const PNPM_PACKAGE_MANAGER_PATTERN = /^pnpm@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const PARENT_TRAVERSAL_SEGMENT = /(?:^|[/\\])\.\.(?:$|[/\\])/u;
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
const PUB_DEPENDENCY_FIELDS = ["dependencies", "dev_dependencies", "dependency_overrides"] as const;
const UNSAFE_PNPM_SETTING_KEYS = new Set([
  "pnpmfile",
  "globalpnpmfile",
  "modulesdir",
  "virtualstoredir",
  "configdependencies",
  "storedir",
  "cachedir",
  "statedir",
  "globaldir",
  "globalbindir",
]);

class WorktreeBootstrapCopyError extends Schema.TaggedError<WorktreeBootstrapCopyError>()(
  "WorktreeBootstrapCopyError",
  {
    source: Schema.String,
    destination: Schema.String,
    cause: Schema.Defect(),
  },
) {}

interface WorktreeBootstrapInput {
  /** Root of the parent checkout being branched from, or null for bare repositories. */
  readonly parentDir: string | null;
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

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const safeParseYaml = (
  content: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: parseYaml(content, { maxAliasCount: 16 }) };
  } catch {
    return { ok: false };
  }
};

const hasUnsafePnpmSettings = (record: Record<string, unknown>): boolean =>
  Object.keys(record).some((key) =>
    UNSAFE_PNPM_SETTING_KEYS.has(key.replace(/-/gu, "").toLowerCase()),
  );

const usesFlutterSdkDoc = (doc: Record<string, unknown>): boolean =>
  PUB_DEPENDENCY_FIELDS.some((field) => {
    const deps = doc[field];
    if (!isPlainObject(deps)) return false;
    return Object.values(deps).some((spec) => isPlainObject(spec) && spec.sdk === "flutter");
  });

/** Extracts member paths from a top-level Dart pub `workspace:` block or flow list. */
export function parsePubWorkspaceMembers(pubspecContent: string): ReadonlyArray<string> {
  const parsed = safeParseYaml(pubspecContent);
  if (!parsed.ok || !isPlainObject(parsed.value) || !Array.isArray(parsed.value.workspace)) {
    return [];
  }
  return parsed.value.workspace
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function usesFlutterSdk(pubspecContent: string): boolean {
  const parsed = safeParseYaml(pubspecContent);
  return parsed.ok && isPlainObject(parsed.value) && usesFlutterSdkDoc(parsed.value);
}

function isSafeVitePlusPackageJson(content: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;

  const hasVitePlus = DEPENDENCY_FIELDS.some((field) => {
    const deps = parsed[field];
    return isPlainObject(deps) && "vite-plus" in deps;
  });
  if (!hasVitePlus) return false;

  if (parsed.packageManager !== undefined) {
    if (
      typeof parsed.packageManager !== "string" ||
      !PNPM_PACKAGE_MANAGER_PATTERN.test(parsed.packageManager)
    ) {
      return false;
    }
  }

  if (isPlainObject(parsed.devEngines) && parsed.devEngines.packageManager !== undefined) {
    const enginePm = parsed.devEngines.packageManager;
    if (!isPlainObject(enginePm) || enginePm.name !== "pnpm") {
      return false;
    }
  }

  if (isPlainObject(parsed.pnpm) && hasUnsafePnpmSettings(parsed.pnpm)) {
    return false;
  }

  return true;
}

function hasUnsafePnpmWorkspaceConfig(content: string): boolean {
  const parsed = safeParseYaml(content);
  if (!parsed.ok) return true;
  if (parsed.value === null || parsed.value === undefined) return false;
  if (!isPlainObject(parsed.value)) return true;
  if (hasUnsafePnpmSettings(parsed.value)) return true;
  if (parsed.value.packages !== undefined) {
    if (!Array.isArray(parsed.value.packages)) return true;
    for (const entry of parsed.value.packages) {
      if (typeof entry !== "string") return true;
      const pattern = entry.trim().replace(/^!/u, "");
      if (pattern === "" || isAbsolutePath(pattern) || PARENT_TRAVERSAL_SEGMENT.test(pattern)) {
        return true;
      }
    }
  }
  return false;
}

/** Single-pass path-boundary rewrite that avoids prefix collisions, double replacement, and `$` expansion. */
export function rewritePathPrefixes(
  content: string,
  sources: ReadonlyArray<string>,
  destination: string,
): string {
  const uniqueSources = [...new Set(sources.filter((value) => value !== ""))].toSorted(
    (left, right) => right.length - left.length,
  );
  if (uniqueSources.length === 0) return content;
  const pattern = new RegExp(
    `(?:${uniqueSources.map(escapeRegExp).join("|")})(?=[/\\\\"'\\s]|$)`,
    "gu",
  );
  return content.replace(pattern, () => destination);
}

export const makeWorktreeBootstrapper = Effect.fn("makeWorktreeBootstrapper")(function* (input: {
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const cloneDirectory = yield* CheckoutCloner.CheckoutCloner;
  const excludeLocks = yield* KeyedLock.make<string>();
  const backgroundTasks = yield* FiberMap.make<string>();
  const backgroundPermits = Semaphore.makeUnsafe(MAX_CONCURRENT_BACKGROUND_BOOTSTRAPS);

  const lstatOrNull = (target: string) =>
    fileSystem.lstat(target).pipe(Effect.orElseSucceed(() => null));

  const isRealFile = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info?.type === "File"));

  const isRealDirectory = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info?.type === "Directory"));

  const pathExistsNoFollow = (target: string) =>
    lstatOrNull(target).pipe(Effect.map((info) => info !== null));

  const canonicalTaskKey = Effect.fnUntraced(function* (worktreePath: string) {
    const resolved = path.resolve(worktreePath);
    const physical = yield* fileSystem
      .realPath(resolved)
      .pipe(Effect.orElseSucceed(() => resolved));
    return hostPlatform === "win32" || hostPlatform === "darwin"
      ? physical.toLowerCase()
      : physical;
  });

  const readBoundedText = Effect.fn("WorktreeBootstrap.readBoundedText")(function* (
    target: string,
    maxBytes: number,
  ) {
    const info = yield* lstatOrNull(target);
    if (info === null || info.type !== "File" || Number(info.size) > maxBytes) return null;
    return yield* fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => null));
  });

  const hasNoSymlinkSegments = Effect.fnUntraced(function* (
    root: string,
    segments: ReadonlyArray<string>,
  ) {
    let current = root;
    for (const segment of segments) {
      current = path.join(current, segment);
      const info = yield* lstatOrNull(current);
      if (info === null) return true;
      if (info.type !== "Directory") return false;
    }
    return true;
  });

  // Uninterruptible so removeWorktree/cancel waits for the underlying kernel copy to stop writing.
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

  const runSilentCommand = Effect.fn("WorktreeBootstrap.runSilentCommand")(function* (options: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeout: Duration.Duration;
  }) {
    const sanitizedEnv: NodeJS.ProcessEnv = {
      ...options.env,
      ...unsetInheritedRepositoryEnv(options.env, hostPlatform),
    };
    const resolved = yield* resolveSpawnCommand(options.command, options.args, {
      env: sanitizedEnv,
      bypassNpmShim: true,
    });
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* commandSpawner.spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            cwd: options.cwd,
            env: sanitizedEnv,
            shell: resolved.shell,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "2 seconds",
          }),
        );
        return yield* child.exitCode;
      }),
    ).pipe(
      Effect.timeoutOption(options.timeout),
      Effect.map((option) => (Option.isSome(option) ? Number(option.value) : null)),
      Effect.orElseSucceed(() => null),
      Effect.catchDefect(() => Effect.succeed(null)),
    );
    return exitCode === 0;
  });

  const cloneOrCopyDirectory = Effect.fn("WorktreeBootstrap.cloneOrCopyDirectory")(function* (
    source: string,
    destination: string,
    options?: { readonly shellCowFallback?: boolean },
  ) {
    let clonerFailedWithErrno = false;
    if (cloneDirectory !== undefined) {
      const cloned = yield* cloneDirectory(source, destination).pipe(
        Effect.uninterruptible,
        Effect.as(true),
        Effect.catch((error) => {
          clonerFailedWithErrno = error.errno !== undefined;
          return fileSystem
            .remove(destination, { recursive: true, force: true })
            .pipe(Effect.ignore, Effect.as(false));
        }),
      );
      if (cloned) return;
    }

    if (options?.shellCowFallback) {
      const env = yield* HostProcess.Environment;
      // Skip `cp -cR` when clonefile(2) already failed with an OS errno (e.g. EXDEV).
      if (hostPlatform === "darwin" && !clonerFailedWithErrno) {
        const ok = yield* runSilentCommand({
          command: "cp",
          args: ["-cR", source, destination],
          cwd: path.dirname(destination),
          env,
          timeout: COW_CLONE_TIMEOUT,
        });
        if (ok) return;
        yield* fileSystem.remove(destination, { recursive: true, force: true }).pipe(Effect.ignore);
      } else if (hostPlatform === "linux") {
        const ok = yield* runSilentCommand({
          command: "cp",
          args: ["-a", "--reflink=auto", source, destination],
          cwd: path.dirname(destination),
          env,
          timeout: COW_CLONE_TIMEOUT,
        });
        if (ok) return;
        yield* fileSystem.remove(destination, { recursive: true, force: true }).pipe(Effect.ignore);
      }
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

  const rewriteSourcePackagesPaths = Effect.fn("WorktreeBootstrap.rewriteSourcePackagesPaths")(
    function* (spmDir: string, sources: ReadonlyArray<string>, destination: string) {
      const realSpmDir = yield* fileSystem.realPath(spmDir).pipe(Effect.orElseSucceed(() => null));
      if (realSpmDir === null) return;

      const candidateFiles: Array<string> = [path.join(spmDir, "workspace-state.json")];
      const checkoutsDir = path.join(spmDir, "checkouts");
      if (yield* isRealDirectory(checkoutsDir)) {
        const checkoutEntries = yield* fileSystem
          .readDirectoryEntries(checkoutsDir)
          .pipe(Effect.orElseSucceed(() => []));
        for (const entry of checkoutEntries) {
          if (entry.type !== "Directory") continue;
          const checkoutGitDir = path.join(checkoutsDir, entry.name, ".git");
          if (!(yield* isRealDirectory(checkoutGitDir))) continue;
          candidateFiles.push(path.join(checkoutGitDir, "config"));
          const objectsDir = path.join(checkoutGitDir, "objects");
          if (!(yield* isRealDirectory(objectsDir))) continue;
          const infoDir = path.join(objectsDir, "info");
          if (yield* isRealDirectory(infoDir)) {
            candidateFiles.push(path.join(infoDir, "alternates"));
          }
        }
      }

      for (const file of candidateFiles) {
        const original = yield* readBoundedText(file, MAX_SPM_REWRITE_BYTES);
        if (original === null) continue;
        const updated = rewritePathPrefixes(original, sources, destination);
        if (updated !== original) {
          const realParent = yield* fileSystem
            .realPath(path.dirname(file))
            .pipe(Effect.orElseSucceed(() => null));
          if (realParent === null || !isWithinRoot(path, realParent, realSpmDir)) continue;
          if (!(yield* isRealFile(file))) continue;
          yield* fileSystem.writeFileString(file, updated);
        }
      }
    },
  );

  const cloneSourcePackages = Effect.fn("WorktreeBootstrap.cloneSourcePackages")(function* (
    rawParentDir: string,
    parentDir: string,
    worktreeDir: string,
  ) {
    const candidates: Array<{ readonly srcSpm: string; readonly relPkgDir: string }> = [];
    const rootSpm = path.join(parentDir, "build", "ios", "SourcePackages");
    if (
      (yield* hasNoSymlinkSegments(parentDir, ["build", "ios", "SourcePackages"])) &&
      (yield* isRealFile(path.join(rootSpm, "workspace-state.json")))
    ) {
      candidates.push({ srcSpm: rootSpm, relPkgDir: "" });
    }
    const topEntries = yield* fileSystem
      .readDirectoryEntries(parentDir)
      .pipe(Effect.orElseSucceed(() => []));
    for (const entry of topEntries) {
      if (entry.type !== "Directory") continue;
      if (entry.name.startsWith(".") || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
      const childDir = path.join(parentDir, entry.name);
      const srcSpm = path.join(childDir, "build", "ios", "SourcePackages");
      if (
        !(yield* hasNoSymlinkSegments(childDir, ["build", "ios", "SourcePackages"])) ||
        !(yield* isRealFile(path.join(srcSpm, "workspace-state.json")))
      ) {
        continue;
      }
      // Nested git repositories get bootstrapped by their own createWorktree call.
      if (yield* pathExistsNoFollow(path.join(childDir, ".git"))) continue;
      candidates.push({ srcSpm, relPkgDir: entry.name });
    }

    const sourcePrefixes = rawParentDir === parentDir ? [parentDir] : [parentDir, rawParentDir];

    for (const { srcSpm, relPkgDir } of candidates) {
      yield* Effect.gen(function* () {
        const dstPkgDir = relPkgDir === "" ? worktreeDir : path.join(worktreeDir, relPkgDir);
        if (!(yield* isRealDirectory(dstPkgDir))) return;
        if (!(yield* hasNoSymlinkSegments(dstPkgDir, ["build", "ios"]))) return;
        const dstSpm = path.join(dstPkgDir, "build", "ios", "SourcePackages");
        if (yield* pathExistsNoFollow(dstSpm)) return;

        const dstParent = path.dirname(dstSpm);
        yield* fileSystem.makeDirectory(dstParent, { recursive: true });
        const realDstParent = yield* fileSystem
          .realPath(dstParent)
          .pipe(Effect.orElseSucceed(() => null));
        if (realDstParent === null || !isWithinRoot(path, realDstParent, worktreeDir)) return;

        const stagedSpm = path.join(
          realDstParent,
          `.SourcePackages.t3-bootstrap-${yield* random.uuidV4()}`,
        );
        let moved = false;
        yield* Effect.gen(function* () {
          yield* cloneOrCopyDirectory(srcSpm, stagedSpm, { shellCowFallback: true });
          yield* rewriteSourcePackagesPaths(stagedSpm, sourcePrefixes, worktreeDir);
          if (yield* pathExistsNoFollow(dstSpm)) return;
          yield* fileSystem.rename(stagedSpm, dstSpm);
          moved = true;
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              moved
                ? Effect.void
                : fileSystem
                    .remove(stagedSpm, { recursive: true, force: true })
                    .pipe(Effect.ignore),
            ),
          ),
        );
      }).pipe(
        catchNonInterrupt("WorktreeBootstrap.cloneSourcePackages failed", {
          srcSpm,
          relPkgDir,
          worktreeDir,
        }),
      );
    }
  });

  const resolveVpExecutable = Effect.fn("WorktreeBootstrap.resolveVpExecutable")(function* (
    env: NodeJS.ProcessEnv,
  ) {
    const onPath = yield* resolveCommandPath("vp", { env });
    if (onPath !== null) return onPath;
    if (hostPlatform === "win32") return null;
    const home = yield* HostProcess.HomeDirectory;
    return yield* resolveCommandPath(path.join(home, ".local", "share", "vite-plus", "bin", "vp"), {
      env,
    });
  });

  const bootstrapVitePlusDeps = Effect.fn("WorktreeBootstrap.bootstrapVitePlusDeps")(function* (
    worktreeDir: string,
  ) {
    if (
      !(yield* isRealFile(path.join(worktreeDir, "pnpm-lock.yaml"))) ||
      !(yield* isRealFile(path.join(worktreeDir, "package.json"))) ||
      (yield* pathExistsNoFollow(path.join(worktreeDir, "node_modules"))) ||
      (yield* pathExistsNoFollow(path.join(worktreeDir, ".t3", "setup-running")))
    ) {
      return;
    }

    for (const configFile of UNTRUSTED_NODE_CONFIG_FILES) {
      if (yield* pathExistsNoFollow(path.join(worktreeDir, configFile))) return;
    }

    const workspaceYamlPath = path.join(worktreeDir, "pnpm-workspace.yaml");
    if (yield* pathExistsNoFollow(workspaceYamlPath)) {
      const workspaceYaml = yield* readBoundedText(workspaceYamlPath, MAX_PACKAGE_JSON_BYTES);
      if (workspaceYaml === null || hasUnsafePnpmWorkspaceConfig(workspaceYaml)) return;
    }

    const packageJson = yield* readBoundedText(
      path.join(worktreeDir, "package.json"),
      MAX_PACKAGE_JSON_BYTES,
    );
    if (packageJson === null || !isSafeVitePlusPackageJson(packageJson)) return;

    const env = yield* HostProcess.Environment;
    // Prefer invoking pnpm directly so vp cannot dispatch to another package manager.
    const installBin =
      (yield* resolveCommandPath("pnpm", { env })) ?? (yield* resolveVpExecutable(env));
    if (installBin === null) return;

    // `--ignore-scripts` and `--ignore-pnpmfile` prevent repo-controlled hook execution on checkout.
    yield* runSilentCommand({
      command: installBin,
      args: [
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--silent",
      ],
      cwd: worktreeDir,
      env: {
        ...env,
        npm_config_ignore_pnpmfile: "true",
        pnpm_config_ignore_pnpmfile: "true",
      },
      timeout: OFFLINE_INSTALL_TIMEOUT,
    });
  });

  const resolvePubTool = Effect.fn("WorktreeBootstrap.resolvePubTool")(function* (pkgDir: string) {
    const content = yield* readBoundedText(path.join(pkgDir, "pubspec.yaml"), MAX_PUBSPEC_BYTES);
    if (content === null) return null;
    const parsed = safeParseYaml(content);
    if (!parsed.ok || !isPlainObject(parsed.value)) return null;

    const realPkgDir = yield* fileSystem.realPath(pkgDir).pipe(Effect.orElseSucceed(() => null));
    if (realPkgDir === null) return null;

    const memberDirs: Array<string> = [];
    let isFlutter = usesFlutterSdkDoc(parsed.value);

    if (parsed.value.workspace !== undefined) {
      if (
        !Array.isArray(parsed.value.workspace) ||
        parsed.value.workspace.length > MAX_PUB_WORKSPACE_MEMBERS
      ) {
        return null;
      }
      for (const rawMember of parsed.value.workspace) {
        if (typeof rawMember !== "string" || rawMember.trim() === "") return null;
        const memberDir = path.resolve(pkgDir, rawMember.trim());
        if (memberDir === pkgDir || !isWithinRoot(path, memberDir, pkgDir)) return null;
        const relSegments = path
          .relative(pkgDir, memberDir)
          .split(path.sep)
          .filter((segment) => segment !== "");
        if (!(yield* hasNoSymlinkSegments(pkgDir, relSegments))) return null;
        const realMemberDir = yield* fileSystem
          .realPath(memberDir)
          .pipe(Effect.orElseSucceed(() => null));
        if (realMemberDir !== null && !isWithinRoot(path, realMemberDir, realPkgDir)) return null;
        memberDirs.push(memberDir);
        if (!isFlutter) {
          const memberPubspec = yield* readBoundedText(
            path.join(memberDir, "pubspec.yaml"),
            MAX_PUBSPEC_BYTES,
          );
          if (memberPubspec !== null) {
            const memberDoc = safeParseYaml(memberPubspec);
            if (!memberDoc.ok || !isPlainObject(memberDoc.value)) return null;
            if (usesFlutterSdkDoc(memberDoc.value)) {
              isFlutter = true;
            }
          }
        }
      }
    }
    return { tool: isFlutter ? ("flutter" as const) : ("dart" as const), memberDirs };
  });

  const hasUnsafeFlutterFiles = Effect.fnUntraced(function* (dir: string) {
    if (yield* pathExistsNoFollow(path.join(dir, "l10n.yaml"))) return true;
    for (const generatedFile of FLUTTER_GENERATED_FILES) {
      const info = yield* lstatOrNull(path.join(dir, generatedFile));
      if (info !== null && info.type !== "File") return true;
    }
    return false;
  });

  const discoverPubPackages = Effect.fn("WorktreeBootstrap.discoverPubPackages")(function* (
    worktreeDir: string,
  ) {
    if (yield* isRealFile(path.join(worktreeDir, "pubspec.yaml"))) {
      return [worktreeDir];
    }
    const entries = yield* fileSystem
      .readDirectoryEntries(worktreeDir)
      .pipe(Effect.orElseSucceed(() => []));
    const packages: Array<string> = [];
    for (const entry of entries) {
      if (packages.length >= MAX_NESTED_PUB_PACKAGES) break;
      if (entry.type !== "Directory") continue;
      if (entry.name.startsWith(".") || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
      const childDir = path.join(worktreeDir, entry.name);
      if (!(yield* isRealFile(path.join(childDir, "pubspec.yaml")))) continue;
      if (yield* pathExistsNoFollow(path.join(childDir, ".git"))) continue;
      packages.push(childDir);
    }
    return packages;
  });

  const bootstrapPubDeps = Effect.fn("WorktreeBootstrap.bootstrapPubDeps")(function* (
    worktreeDir: string,
  ) {
    const packages = yield* discoverPubPackages(worktreeDir);
    if (packages.length === 0) return;

    const env = yield* HostProcess.Environment;
    for (const pkgDir of packages) {
      if (yield* pathExistsNoFollow(path.join(pkgDir, ".dart_tool"))) {
        continue;
      }
      const lockfilePath = path.join(pkgDir, "pubspec.lock");
      const hasLockfile = yield* isRealFile(lockfilePath);
      if (!hasLockfile) {
        if (yield* pathExistsNoFollow(lockfilePath)) continue;
        // Avoid creating an untracked pubspec.lock in repositories that don't ignore it.
        const lockIgnored = yield* input.execute({
          operation: "WorktreeBootstrap.checkIgnoredPubspecLock",
          cwd: pkgDir,
          args: ["check-ignore", "-q", "--", "pubspec.lock"],
          allowNonZeroExit: true,
          timeoutMs: GIT_PROBE_TIMEOUT_MS,
        });
        if (lockIgnored.exitCode !== 0) continue;
      }
      const resolvedPub = yield* resolvePubTool(pkgDir);
      if (resolvedPub === null) continue;
      let unsafeMember = false;
      for (const memberDir of resolvedPub.memberDirs) {
        if (yield* pathExistsNoFollow(path.join(memberDir, ".dart_tool"))) {
          unsafeMember = true;
          break;
        }
      }
      if (unsafeMember) continue;
      if (resolvedPub.tool === "flutter") {
        let unsafeFlutter = false;
        for (const dir of [pkgDir, ...resolvedPub.memberDirs]) {
          if (yield* hasUnsafeFlutterFiles(dir)) {
            unsafeFlutter = true;
            break;
          }
        }
        if (unsafeFlutter) continue;
      }
      const toolBin = yield* resolveCommandPath(resolvedPub.tool, { env });
      if (toolBin === null) continue;
      yield* runSilentCommand({
        command: toolBin,
        args: hasLockfile
          ? ["pub", "get", "--offline", "--enforce-lockfile"]
          : ["pub", "get", "--offline"],
        cwd: pkgDir,
        env,
        timeout: OFFLINE_INSTALL_TIMEOUT,
      });
    }
  });

  const bootstrap = Effect.fn("WorktreeBootstrap.bootstrap")(function* (
    bootstrapInput: WorktreeBootstrapInput,
  ) {
    const worktreeKey = yield* canonicalTaskKey(bootstrapInput.worktreeDir);
    const worktreeDir = yield* fileSystem
      .realPath(bootstrapInput.worktreeDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(bootstrapInput.worktreeDir)));
    const commonDir =
      bootstrapInput.commonDir === null
        ? null
        : yield* fileSystem
            .realPath(bootstrapInput.commonDir)
            .pipe(Effect.orElseSucceed(() => path.resolve(bootstrapInput.commonDir!)));
    const rawParentDir =
      bootstrapInput.parentDir === null ? null : path.resolve(bootstrapInput.parentDir);
    const resolvedParentDir =
      rawParentDir === null
        ? null
        : yield* fileSystem.realPath(rawParentDir).pipe(Effect.orElseSucceed(() => rawParentDir));
    // Ignore bare repositories and no-op self-copies.
    const parentDir =
      resolvedParentDir === null ||
      resolvedParentDir === worktreeDir ||
      (commonDir !== null && resolvedParentDir === commonDir)
        ? null
        : resolvedParentDir;

    // Fast foreground steps so .env and .agents/ are ready before setup scripts or agents start.
    if (parentDir !== null) {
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
    }

    // Non-blocking best-effort cache and offline dependency seeding.
    const hostEnv = yield* HostProcess.Environment;
    const hostHome = yield* HostProcess.HomeDirectory;
    const background = backgroundPermits
      .withPermit(
        Effect.gen(function* () {
          if (parentDir !== null && rawParentDir !== null) {
            yield* cloneSourcePackages(rawParentDir, parentDir, worktreeDir).pipe(
              catchNonInterrupt("WorktreeBootstrap.cloneSourcePackages failed", {
                parentDir,
                worktreeDir,
              }),
            );
          }
          yield* bootstrapVitePlusDeps(worktreeDir).pipe(
            catchNonInterrupt("WorktreeBootstrap.bootstrapVitePlusDeps failed", { worktreeDir }),
          );
          yield* bootstrapPubDeps(worktreeDir).pipe(
            catchNonInterrupt("WorktreeBootstrap.bootstrapPubDeps failed", { worktreeDir }),
          );
        }),
      )
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.Environment, hostEnv),
        Effect.provideService(HostProcess.HomeDirectory, hostHome),
      );
    yield* FiberMap.run(backgroundTasks, worktreeKey, background);
  });

  const cancel = Effect.fnUntraced(function* (worktreePath: string) {
    yield* FiberMap.remove(backgroundTasks, yield* canonicalTaskKey(worktreePath));
  });

  const awaitBackground = Effect.fnUntraced(function* (worktreePath: string) {
    const running = yield* FiberMap.get(backgroundTasks, yield* canonicalTaskKey(worktreePath));
    if (Option.isSome(running)) {
      yield* Fiber.await(running.value).pipe(Effect.asVoid);
    }
  });

  return {
    bootstrap,
    cancel,
    awaitBackground,
  };
});
