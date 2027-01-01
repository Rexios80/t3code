import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { lock } from "proper-lockfile";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import {
  WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
  ceilingDirectoriesEnv,
  serverGitConfigEnv,
  unsetInheritedRepositoryEnv,
} from "../../vcs/VcsProcess.ts";

const MAX_DISCOVERY_DEPTH = 4;
const MAX_DISCOVERY_DIRECTORIES = 512;
const GIT_COMMAND_TIMEOUT = "5 seconds";
const CONFIG_LOCK_STALE_MS = 15_000;
const CONFIG_LOCK_RETRIES = 10;
const CONCURRENT_WRITE_ATTEMPTS = 3;

const SKIPPED_DISCOVERY_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
]);

const configPathLocks = Effect.runSync(KeyedLock.make<string>());

class ConfigChangedConcurrentlyError extends Schema.TaggedError<ConfigChangedConcurrentlyError>()(
  "ConfigChangedConcurrentlyError",
  { configPath: Schema.String },
) {}

class ConfigLockError extends Schema.TaggedError<ConfigLockError>()("ConfigLockError", {
  configPath: Schema.String,
  cause: Schema.Defect(),
}) {}

const UNSAFE_GRANT_COMMON_DIR_CHARS = /[()[\]{}*?\u0000-\u001F\u007F]/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

function hasSafeGrantPathCharacters(commonDir: string): boolean {
  return commonDir.length > 0 && !UNSAFE_GRANT_COMMON_DIR_CHARS.test(commonDir);
}

function formatReadFileGrant(commonDir: string): string {
  return `read_file(${commonDir})`;
}

function formatSafeReadFileGrants(commonDirs: ReadonlyArray<string>): ReadonlyArray<string> {
  return commonDirs.filter(hasSafeGrantPathCharacters).map(formatReadFileGrant);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function pathKey(platform: NodeJS.Platform, value: string): string {
  return platform === "win32" ? value.toLowerCase() : value;
}

function isSameOrInsidePath(
  platform: NodeJS.Platform,
  path: Path.Path,
  root: string,
  candidate: string,
): boolean {
  const relative = path.relative(pathKey(platform, root), pathKey(platform, candidate));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function deduplicateOuterCommonDirs(
  platform: NodeJS.Platform,
  path: Path.Path,
  commonDirs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const byKey = new Map<string, string>();
  for (const dir of commonDirs) {
    const key = pathKey(platform, dir);
    if (!byKey.has(key)) byKey.set(key, dir);
  }
  const unique = [...byKey.values()].toSorted((left, right) => left.length - right.length);
  const kept: Array<string> = [];
  for (const dir of unique) {
    // Submodule common dirs live under `<parent-common-dir>/modules/...` and are already covered.
    if (kept.some((outer) => isSameOrInsidePath(platform, path, outer, dir))) {
      continue;
    }
    kept.push(dir);
  }
  return kept.toSorted();
}

function detectJsonIndent(raw: string | undefined): string | number {
  if (raw === undefined) return 2;
  const match = /\r?\n([ \t]+)"/.exec(raw);
  return match?.[1] ?? 2;
}

function serializePreservingFormatting(
  data: Record<string, unknown>,
  raw: string | undefined,
): string {
  const indent = detectJsonIndent(raw);
  const eol = raw !== undefined && raw.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = raw === undefined || raw.trim().length === 0 ? true : raw.endsWith("\n");
  const body = JSON.stringify(data, null, indent);
  const normalized = eol === "\r\n" ? body.replaceAll("\n", "\r\n") : body;
  return trailingNewline ? `${normalized}${eol}` : normalized;
}

const runGit = Effect.fn("AntigravityWorktreeGrants.runGit")(function* (
  args: ReadonlyArray<string>,
): Effect.fn.Return<string | null, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args], {
          env: {
            ...unsetInheritedRepositoryEnv(process.env, platform),
            ...serverGitConfigEnv(process.env, platform),
            ...ceilingDirectoriesEnv(process.env, homeDir, platform),
            LANGUAGE: "C",
          },
          extendEnv: true,
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return Number(exitCode) === 0 ? stdout : null;
    }),
  ).pipe(
    Effect.timeoutOption(GIT_COMMAND_TIMEOUT),
    Effect.map((result) => Option.getOrElse(result, () => null)),
    Effect.orElseSucceed(() => null),
  );
});

const resolveSingleGitCommonDir = Effect.fn("AntigravityWorktreeGrants.resolveSingleGitCommonDir")(
  function* (
    dir: string,
    options?: { readonly explicitGitDir?: boolean },
  ): Effect.fn.Return<
    string | null,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const args =
      options?.explicitGitDir === true
        ? ["--git-dir", dir, "rev-parse", "--git-common-dir"]
        : ["-C", dir, "rev-parse", "--git-common-dir"];
    const stdout = yield* runGit(args);
    if (stdout === null) return null;
    const raw = stdout.replace(/\r?\n$/u, "");
    if (raw.length === 0) return null;
    const resolved = path.resolve(dir, raw);
    return yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => null));
  },
);

const isSafeGrantCommonDir = Effect.fn("AntigravityWorktreeGrants.isSafeGrantCommonDir")(function* (
  commonDir: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  if (!hasSafeGrantPathCharacters(commonDir)) return false;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const info = yield* fs.stat(commonDir).pipe(Effect.orElseSucceed(() => null));
  if (info?.type !== "Directory") return false;
  // Reject world-writable directories (e.g. /tmp) so an untrusted workspace cannot grant broad temp reads.
  if (platform !== "win32" && (info.mode & 0o002) !== 0) return false;
  return true;
});

/**
 * Verifies bidirectional linked-worktree ownership before granting `read_file(<commonDir>)`:
 * `gitDir` must differ from `commonDir`, live inside `<commonDir>/worktrees/` with no symlink hops,
 * and `<gitDir>/gitdir` (owned by the target repo) must resolve back to `<topLevel>/.git`.
 */
const resolveVerifiedLinkedWorktreeCommonDir = Effect.fn(
  "AntigravityWorktreeGrants.resolveVerifiedLinkedWorktreeCommonDir",
)(function* (
  dir: string,
  options: { readonly exactWorktreeRoot: boolean },
): Effect.fn.Return<
  string | null,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const stdout = yield* runGit([
    "-C",
    dir,
    "rev-parse",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ]);
  if (stdout === null) return null;
  const lines = stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (lines.length !== 3) return null;
  const [rawTopLevel, rawGitDir, rawCommonDir] = lines;
  if (!rawTopLevel || !rawGitDir || !rawCommonDir) return null;

  const resolvedTopLevel = path.resolve(dir, rawTopLevel);
  const resolvedGitDir = path.resolve(dir, rawGitDir);
  const resolvedCommonDir = path.resolve(dir, rawCommonDir);

  const [canonicalDir, canonicalTopLevel, canonicalGitDir, canonicalCommonDir] = yield* Effect.all([
    fs.realPath(dir).pipe(Effect.orElseSucceed(() => null)),
    fs.realPath(resolvedTopLevel).pipe(Effect.orElseSucceed(() => null)),
    fs.realPath(resolvedGitDir).pipe(Effect.orElseSucceed(() => null)),
    fs.realPath(resolvedCommonDir).pipe(Effect.orElseSucceed(() => null)),
  ]);
  if (
    canonicalDir === null ||
    canonicalTopLevel === null ||
    canonicalGitDir === null ||
    canonicalCommonDir === null
  ) {
    return null;
  }

  if (options.exactWorktreeRoot) {
    if (pathKey(platform, canonicalTopLevel) !== pathKey(platform, canonicalDir)) return null;
  } else if (!isSameOrInsidePath(platform, path, canonicalTopLevel, canonicalDir)) {
    return null;
  }

  if (pathKey(platform, canonicalGitDir) === pathKey(platform, canonicalCommonDir)) return null;
  if (!(yield* isSafeGrantCommonDir(canonicalCommonDir))) return null;

  // Require `gitDir` itself not to be a symlink and to be a direct child `<commonDir>/worktrees/<name>`
  // with a regular `commondir` file and no symlink at `<commonDir>/worktrees`.
  const worktreesRoot = path.join(canonicalCommonDir, "worktrees");
  if (pathKey(platform, path.dirname(canonicalGitDir)) !== pathKey(platform, worktreesRoot)) {
    return null;
  }
  const [rawGitDirLstat, worktreesRootLstat, canonicalGitDirLstat, commonDirFileLstat] =
    yield* Effect.all([
      fs.lstat(resolvedGitDir).pipe(Effect.orElseSucceed(() => null)),
      fs.lstat(worktreesRoot).pipe(Effect.orElseSucceed(() => null)),
      fs.lstat(canonicalGitDir).pipe(Effect.orElseSucceed(() => null)),
      fs.lstat(path.join(canonicalGitDir, "commondir")).pipe(Effect.orElseSucceed(() => null)),
    ]);
  if (
    rawGitDirLstat?.type !== "Directory" ||
    worktreesRootLstat?.type !== "Directory" ||
    canonicalGitDirLstat?.type !== "Directory" ||
    commonDirFileLstat?.type !== "File"
  ) {
    return null;
  }

  // Bidirectional check: `<gitDir>/gitdir` lives in the target repo and must resolve back to `<topLevel>/.git`.
  const gitdirBackRefFile = path.join(canonicalGitDir, "gitdir");
  const backRefFileLstat = yield* fs
    .lstat(gitdirBackRefFile)
    .pipe(Effect.orElseSucceed(() => null));
  if (backRefFileLstat?.type !== "File") return null;

  const rawBackRef = yield* fs.readFileString(gitdirBackRefFile).pipe(
    Effect.map((content) => content.replace(/\r?\n$/u, "")),
    Effect.orElseSucceed(() => null),
  );
  if (rawBackRef === null || rawBackRef.length === 0 || CONTROL_CHARS.test(rawBackRef)) {
    return null;
  }

  const resolvedBackRef = path.resolve(canonicalGitDir, rawBackRef);
  const expectedDotGit = path.join(canonicalTopLevel, ".git");
  const [backRefLstat, expectedDotGitLstat] = yield* Effect.all([
    fs.lstat(resolvedBackRef).pipe(Effect.orElseSucceed(() => null)),
    fs.lstat(expectedDotGit).pipe(Effect.orElseSucceed(() => null)),
  ]);
  if (backRefLstat?.type !== "File" || expectedDotGitLstat?.type !== "File") return null;

  const [canonicalBackRef, canonicalExpectedDotGit] = yield* Effect.all([
    fs.realPath(resolvedBackRef).pipe(Effect.orElseSucceed(() => null)),
    fs.realPath(expectedDotGit).pipe(Effect.orElseSucceed(() => null)),
  ]);
  if (
    canonicalBackRef === null ||
    canonicalExpectedDotGit === null ||
    pathKey(platform, canonicalBackRef) !== pathKey(platform, canonicalExpectedDotGit)
  ) {
    return null;
  }

  return canonicalCommonDir;
});

const inspectGitEntry = Effect.fn("AntigravityWorktreeGrants.inspectGitEntry")(function* (
  dir: string,
): Effect.fn.Return<
  "none" | "local-repo-dir" | "git-entry",
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dotGit = path.join(dir, ".git");
  const info = yield* fs.lstat(dotGit).pipe(Effect.option);
  if (Option.isNone(info)) return "none";
  // Real git linked worktrees always use a `.git` file, never a `.git` directory with `commondir`.
  if (info.value.type === "Directory") return "local-repo-dir";
  // Ignore symlinked `.git` entries so an untrusted workspace cannot grant reads on arbitrary repos.
  return info.value.type === "File" ? "git-entry" : "none";
});

const isBareRepositoryDirectory = Effect.fn("AntigravityWorktreeGrants.isBareRepositoryDirectory")(
  function* (dir: string): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const [headInfo, objectsInfo] = yield* Effect.all([
      fs.lstat(path.join(dir, "HEAD")).pipe(Effect.option),
      fs.lstat(path.join(dir, "objects")).pipe(Effect.option),
    ]);
    return (
      Option.isSome(headInfo) &&
      headInfo.value.type === "File" &&
      Option.isSome(objectsInfo) &&
      objectsInfo.value.type === "Directory"
    );
  },
);

const walkNestedGitDirectories = Effect.fn("AntigravityWorktreeGrants.walkNestedGitDirectories")(
  function* (
    rootDir: string,
    maxDepth: number,
  ): Effect.fn.Return<
    ReadonlyArray<{ readonly dir: string; readonly kind: "local-repo-dir" | "git-entry" }>,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const found: Array<{ readonly dir: string; readonly kind: "local-repo-dir" | "git-entry" }> =
      [];
    const queue: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: rootDir, depth: 0 },
    ];
    let visited = 0;

    while (queue.length > 0 && visited < MAX_DISCOVERY_DIRECTORIES) {
      const current = queue.shift()!;
      if (current.depth >= maxDepth) continue;
      const entries = yield* fs
        .readDirectoryEntries(current.dir)
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of entries) {
        if (visited >= MAX_DISCOVERY_DIRECTORIES) break;
        if (entry.type !== "Directory" || SKIPPED_DISCOVERY_DIRS.has(entry.name)) {
          continue;
        }
        visited += 1;
        const childDir = path.join(current.dir, entry.name);
        const kind = yield* inspectGitEntry(childDir);
        if (kind !== "none") {
          found.push({ dir: childDir, kind });
          continue;
        }
        if (current.depth + 1 < maxDepth) {
          queue.push({ dir: childDir, depth: current.depth + 1 });
        }
      }
    }

    return found;
  },
);

const discoverGitCommonDirs = Effect.fn("AntigravityWorktreeGrants.discoverGitCommonDirs")(
  function* (
    dir: string,
    options: { readonly externalOnly: boolean },
  ): Effect.fn.Return<
    ReadonlyArray<string>,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const root = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => null));
    if (root === null) return [];
    const rootInfo = yield* fs.stat(root).pipe(Effect.orElseSucceed(() => null));
    if (rootInfo?.type !== "Directory") return [];

    const collected: Array<string> = [];
    const record = (commonDir: string | null) => {
      if (commonDir === null) return;
      if (options.externalOnly && isSameOrInsidePath(platform, path, root, commonDir)) return;
      collected.push(commonDir);
    };

    const rootKind = yield* inspectGitEntry(root);
    if (rootKind === "local-repo-dir" && options.externalOnly) {
      return [];
    }

    if (rootKind !== "none") {
      record(
        options.externalOnly
          ? yield* resolveVerifiedLinkedWorktreeCommonDir(root, { exactWorktreeRoot: true })
          : yield* resolveSingleGitCommonDir(root),
      );
      // TaskFolders can combine a root repository with direct nested repository worktrees.
      const nested = yield* walkNestedGitDirectories(root, 1);
      for (const candidate of nested) {
        if (!options.externalOnly) {
          record(yield* resolveSingleGitCommonDir(candidate.dir));
        } else if (candidate.kind === "git-entry") {
          record(
            yield* resolveVerifiedLinkedWorktreeCommonDir(candidate.dir, {
              exactWorktreeRoot: true,
            }),
          );
        }
      }
      return deduplicateOuterCommonDirs(platform, path, collected);
    }

    // With `safe.bareRepository=explicit`, bare repos require `--git-dir` explicitly.
    if (!options.externalOnly && (yield* isBareRepositoryDirectory(root))) {
      record(yield* resolveSingleGitCommonDir(root, { explicitGitDir: true }));
      return deduplicateOuterCommonDirs(platform, path, collected);
    }

    // `root` has no `.git` directly: it may be inside an enclosing worktree or a multi-repo folder.
    const enclosingCommonDir = options.externalOnly
      ? yield* resolveVerifiedLinkedWorktreeCommonDir(root, { exactWorktreeRoot: false })
      : yield* resolveSingleGitCommonDir(root);
    if (enclosingCommonDir !== null) {
      record(enclosingCommonDir);
      return deduplicateOuterCommonDirs(platform, path, collected);
    }

    const nested = yield* walkNestedGitDirectories(root, MAX_DISCOVERY_DEPTH);
    for (const candidate of nested) {
      if (!options.externalOnly) {
        record(yield* resolveSingleGitCommonDir(candidate.dir));
      } else if (candidate.kind === "git-entry") {
        record(
          yield* resolveVerifiedLinkedWorktreeCommonDir(candidate.dir, {
            exactWorktreeRoot: true,
          }),
        );
      }
    }
    return deduplicateOuterCommonDirs(platform, path, collected);
  },
);

/**
 * Resolves canonical Git common directories outside `workspaceDir` for a single worktree,
 * a subdirectory inside a worktree, or a multi-repo folder containing nested git worktrees.
 */
export const resolveWorkspaceGitCommonDirs = (workspaceDir: string) =>
  discoverGitCommonDirs(workspaceDir, { externalOnly: true });

const discoverAntigravityProfileConfigPaths = Effect.fn(
  "AntigravityWorktreeGrants.discoverAntigravityProfileConfigPaths",
)(function* (
  stateDir: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const profilesRoot = path.join(stateDir, "providers", "antigravity");
  const entries = yield* fs.readDirectoryEntries(profilesRoot).pipe(Effect.orElseSucceed(() => []));
  const seen = new Set<string>();
  const paths: Array<string> = [];
  for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
    if (entry.type !== "Directory") continue;
    const candidate = path.join(profilesRoot, entry.name, "config", "config.json");
    const canonical = yield* resolveSymlinkTarget(candidate).pipe(
      Effect.orElseSucceed(() => candidate),
    );
    const key = pathKey(platform, canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(candidate);
  }
  return paths;
});

function extractExistingAllowList(raw: string):
  | {
      readonly kind: "ok";
      readonly data: Record<string, unknown>;
      readonly allow: Array<unknown> | undefined;
    }
  | { readonly kind: "skip"; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      kind: "skip",
      reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "skip", reason: "top-level value is not an object" };
  }
  const userSettings = parsed.userSettings;
  if (userSettings !== undefined && userSettings !== null && !isPlainObject(userSettings)) {
    return { kind: "skip", reason: "userSettings is not an object" };
  }
  const globalPermissionGrants = isPlainObject(userSettings)
    ? userSettings.globalPermissionGrants
    : undefined;
  if (
    globalPermissionGrants !== undefined &&
    globalPermissionGrants !== null &&
    !isPlainObject(globalPermissionGrants)
  ) {
    return { kind: "skip", reason: "userSettings.globalPermissionGrants is not an object" };
  }
  const allow = isPlainObject(globalPermissionGrants) ? globalPermissionGrants.allow : undefined;
  if (allow !== undefined && allow !== null && !Array.isArray(allow)) {
    return { kind: "skip", reason: "userSettings.globalPermissionGrants.allow is not an array" };
  }
  return { kind: "ok", data: parsed, allow: Array.isArray(allow) ? allow : undefined };
}

function ensureMutableAllowList(data: Record<string, unknown>): Array<unknown> {
  if (!isPlainObject(data.userSettings)) {
    data.userSettings = {};
  }
  const userSettings = data.userSettings as Record<string, unknown>;
  if (!isPlainObject(userSettings.globalPermissionGrants)) {
    userSettings.globalPermissionGrants = {};
  }
  const grants = userSettings.globalPermissionGrants as Record<string, unknown>;
  if (!Array.isArray(grants.allow)) {
    grants.allow = [];
  }
  return grants.allow as Array<unknown>;
}

const readRegularConfigFile = Effect.fn("AntigravityWorktreeGrants.readRegularConfigFile")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(filePath).pipe(
      Effect.map((stat): FileSystem.File.Info | undefined => stat),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    );
    if (info === undefined) return { kind: "missing" } as const;
    if (info.type !== "File") return { kind: "not-file" } as const;
    return { kind: "file", raw: yield* fs.readFileString(filePath) } as const;
  },
);

interface UpdateAntigravityConfigGrantsInput {
  readonly configPath: string;
  readonly add?: ReadonlyArray<string>;
  readonly remove?: ReadonlyArray<string>;
  readonly createIfMissing?: boolean;
}

interface UpdateAntigravityConfigGrantsResult {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

const EMPTY_UPDATE_RESULT: UpdateAntigravityConfigGrantsResult = { added: [], removed: [] };

/**
 * Atomically adds and/or removes entries from `userSettings.globalPermissionGrants.allow` in an
 * Antigravity `config/config.json`, preserving existing keys, formatting, and permissions.
 * Invalid, non-standard, or unwritable files are skipped with a warning rather than failing.
 */
export const updateAntigravityConfigGrants = Effect.fn(
  "AntigravityWorktreeGrants.updateAntigravityConfigGrants",
)(function* (
  input: UpdateAntigravityConfigGrantsInput,
): Effect.fn.Return<UpdateAntigravityConfigGrantsResult, never, FileSystem.FileSystem | Path.Path> {
  const add = [...new Set(input.add ?? [])];
  const remove = [...new Set(input.remove ?? [])];
  const removeSet = new Set(remove);
  if (add.length === 0 && remove.length === 0) {
    return EMPTY_UPDATE_RESULT;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const createIfMissing = input.createIfMissing === true;

  return yield* Effect.gen(function* () {
    const targetPath = yield* resolveSymlinkTarget(input.configPath);
    const targetDir = path.dirname(targetPath);

    if (createIfMissing && add.length > 0) {
      yield* fs.makeDirectory(targetDir, { recursive: true });
    } else if (!(yield* fs.exists(targetPath))) {
      return EMPTY_UPDATE_RESULT;
    }

    const canonicalDir = yield* fs.realPath(targetDir);
    const canonicalTarget = path.join(canonicalDir, path.basename(targetPath));

    return yield* configPathLocks.withLock(
      pathKey(platform, canonicalTarget),
      Effect.gen(function* () {
        // Symmetric fast path: skip disk locking when no change is needed on the current file.
        const prefetched = yield* readRegularConfigFile(canonicalTarget);
        if (prefetched.kind === "missing" && (!createIfMissing || add.length === 0)) {
          return EMPTY_UPDATE_RESULT;
        }
        if (prefetched.kind === "not-file") {
          yield* Effect.logWarning(
            "Skipping Antigravity config.json grant update (target is not a regular file).",
            { configPath: input.configPath },
          );
          return EMPTY_UPDATE_RESULT;
        }
        if (prefetched.kind === "file" && prefetched.raw.trim().length > 0) {
          const inspected = extractExistingAllowList(prefetched.raw);
          if (inspected.kind === "ok") {
            const allow = inspected.allow;
            const needsAdd = add.some((grant) => !(allow?.includes(grant) ?? false));
            const needsRemove =
              allow !== undefined && remove.some((grant) => allow.includes(grant));
            if (!needsAdd && !needsRemove) {
              return EMPTY_UPDATE_RESULT;
            }
          }
        }

        const lockfilePath = path.join(canonicalDir, `.${path.basename(canonicalTarget)}.lock`);
        const attemptLockedUpdate = Effect.scoped(
          Effect.gen(function* () {
            let compromised = false;
            yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () =>
                  lock(canonicalDir, {
                    realpath: false,
                    lockfilePath,
                    stale: CONFIG_LOCK_STALE_MS,
                    retries: {
                      retries: CONFIG_LOCK_RETRIES,
                      factor: 1.5,
                      minTimeout: 20,
                      maxTimeout: 200,
                    },
                    onCompromised: () => {
                      compromised = true;
                    },
                  }),
                catch: (cause) => new ConfigLockError({ configPath: canonicalTarget, cause }),
              }),
              (release) => Effect.promise(() => release().catch(() => undefined)),
            );

            const current = yield* readRegularConfigFile(canonicalTarget);
            if (current.kind === "not-file") {
              yield* Effect.logWarning(
                "Skipping Antigravity config.json grant update (target is not a regular file).",
                { configPath: input.configPath },
              );
              return EMPTY_UPDATE_RESULT;
            }

            let raw: string | undefined;
            let data: Record<string, unknown>;
            let existingAllow: Array<unknown> | undefined;

            if (current.kind === "missing") {
              if (!createIfMissing || add.length === 0) {
                return EMPTY_UPDATE_RESULT;
              }
              raw = undefined;
              data = {};
              existingAllow = undefined;
            } else {
              raw = current.raw;
              if (raw.trim().length === 0) {
                if (!createIfMissing || add.length === 0) {
                  return EMPTY_UPDATE_RESULT;
                }
                data = {};
                existingAllow = undefined;
              } else {
                const inspected = extractExistingAllowList(raw);
                if (inspected.kind === "skip") {
                  yield* Effect.logWarning("Skipping Antigravity config.json grant update.", {
                    configPath: input.configPath,
                    reason: inspected.reason,
                  });
                  return EMPTY_UPDATE_RESULT;
                }
                data = inspected.data;
                existingAllow = inspected.allow;
              }
            }

            const toAdd = add.filter((grant) => !(existingAllow?.includes(grant) ?? false));
            const toRemove =
              existingAllow === undefined
                ? []
                : remove.filter((grant) => existingAllow.includes(grant));

            if (toAdd.length === 0 && toRemove.length === 0) {
              return EMPTY_UPDATE_RESULT;
            }

            const allow = ensureMutableAllowList(data);
            const nextAllow =
              toRemove.length > 0
                ? allow.filter((entry) => !(typeof entry === "string" && removeSet.has(entry)))
                : [...allow];
            for (const grant of toAdd) {
              if (!nextAllow.includes(grant)) {
                nextAllow.push(grant);
              }
            }
            (
              (data.userSettings as Record<string, unknown>).globalPermissionGrants as Record<
                string,
                unknown
              >
            ).allow = nextAllow;

            const serialized = serializePreservingFormatting(data, raw);
            yield* writeFileStringAtomically({
              filePath: canonicalTarget,
              contents: serialized,
              // Guard against a lost lock lease or an external writer (such as agy) modifying config.json.
              beforeRename: Effect.suspend(() =>
                compromised
                  ? Effect.fail(new ConfigChangedConcurrentlyError({ configPath: canonicalTarget }))
                  : fs.readFileString(canonicalTarget).pipe(
                      Effect.map((latest): string | undefined => latest),
                      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
                      Effect.flatMap((latest) =>
                        latest === raw
                          ? Effect.void
                          : Effect.fail(
                              new ConfigChangedConcurrentlyError({ configPath: canonicalTarget }),
                            ),
                      ),
                    ),
              ),
            });

            return {
              added: toAdd,
              removed: toRemove,
            } satisfies UpdateAntigravityConfigGrantsResult;
          }),
        );

        return yield* attemptLockedUpdate.pipe(
          Effect.retry({
            times: CONCURRENT_WRITE_ATTEMPTS - 1,
            while: (error) =>
              Predicate.isObject(error) &&
              "_tag" in error &&
              error._tag === "ConfigChangedConcurrentlyError",
          }),
        );
      }),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not update Antigravity config.json permission grants.", {
        configPath: input.configPath,
        error,
      }).pipe(Effect.as(EMPTY_UPDATE_RESULT)),
    ),
  );
});

/**
 * Ensures worktree `read_file(<git-common-dir>)` grants exist in a single Antigravity profile's
 * `config/config.json` before starting or activating a session. Never fails session startup.
 */
export const ensureAntigravityProfileWorktreeGrants = Effect.fn(
  "AntigravityWorktreeGrants.ensureAntigravityProfileWorktreeGrants",
)(function* (input: {
  readonly profileDirectory: string;
  readonly workspaceDir: string;
}): Effect.fn.Return<
  void,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const commonDirs = yield* resolveWorkspaceGitCommonDirs(input.workspaceDir);
  const grants = formatSafeReadFileGrants(commonDirs);
  if (grants.length === 0) return;
  yield* updateAntigravityConfigGrants({
    configPath: path.join(input.profileDirectory, "config", "config.json"),
    add: grants,
    createIfMissing: true,
  });
});

interface WorktreePorcelainEntry {
  readonly path: string;
  readonly prunable: boolean;
}

function parseWorktreeListPorcelain(
  output: string,
  nulDelimited: boolean,
): ReadonlyArray<WorktreePorcelainEntry> {
  const records = nulDelimited ? output.split("\0") : output.replaceAll("\r\n", "\n").split("\n");
  const entries: Array<WorktreePorcelainEntry> = [];
  let currentPath: string | undefined;
  let prunable = false;

  const flush = () => {
    if (currentPath !== undefined) {
      entries.push({ path: currentPath, prunable });
    }
    currentPath = undefined;
    prunable = false;
  };

  for (const record of records) {
    if (record === "") {
      flush();
      continue;
    }
    if (record.startsWith("worktree ")) {
      flush();
      currentPath = record.slice("worktree ".length);
    } else if (record === "prunable" || record.startsWith("prunable ")) {
      prunable = true;
    }
  }
  flush();
  return entries;
}

const readExistingProfileGrants = Effect.fn("AntigravityWorktreeGrants.readExistingProfileGrants")(
  function* (configPaths: ReadonlyArray<string>) {
    const present = new Set<string>();
    for (const configPath of configPaths) {
      const targetPath = yield* resolveSymlinkTarget(configPath).pipe(
        Effect.orElseSucceed(() => configPath),
      );
      const read = yield* readRegularConfigFile(targetPath).pipe(
        Effect.orElseSucceed(() => ({ kind: "missing" }) as const),
      );
      if (read.kind !== "file" || read.raw.trim().length === 0) continue;
      const inspected = extractExistingAllowList(read.raw);
      if (inspected.kind !== "ok" || inspected.allow === undefined) continue;
      for (const entry of inspected.allow) {
        if (typeof entry === "string") present.add(entry);
      }
    }
    return present;
  },
);

const pruneUnusedGrantsAcrossProfiles = Effect.fn(
  "AntigravityWorktreeGrants.pruneUnusedGrantsAcrossProfiles",
)(function* (input: {
  readonly configPaths: ReadonlyArray<string>;
  readonly commonDirs: ReadonlyArray<string>;
  readonly activeRoots: ReadonlyArray<string>;
}): Effect.fn.Return<
  void,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  if (input.commonDirs.length === 0 || input.configPaths.length === 0) return;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  // Early-exit before any git or project-root scans if no profile actually holds a matching grant.
  const presentGrants = yield* readExistingProfileGrants(input.configPaths);
  const candidates: Array<{
    readonly rawCommonDir: string;
    readonly canonicalCommonDir: string;
    readonly key: string;
  }> = [];
  for (const rawCommonDir of new Set(input.commonDirs)) {
    const canonicalCommonDir = yield* fs
      .realPath(rawCommonDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(rawCommonDir)));
    if (
      !presentGrants.has(formatReadFileGrant(canonicalCommonDir)) &&
      !presentGrants.has(formatReadFileGrant(rawCommonDir))
    ) {
      continue;
    }
    candidates.push({
      rawCommonDir,
      canonicalCommonDir,
      key: pathKey(platform, canonicalCommonDir),
    });
  }
  if (candidates.length === 0) return;

  // Canonicalize active project & thread roots once; lazily walk external common dirs only if needed.
  const canonicalActiveRoots: Array<string> = [];
  const seenRoots = new Set<string>();
  for (const activeRoot of input.activeRoots) {
    const canonical = yield* fs
      .realPath(activeRoot)
      .pipe(Effect.orElseSucceed(() => path.resolve(activeRoot)));
    const key = pathKey(platform, canonical);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    canonicalActiveRoots.push(canonical);
  }
  let cachedExternalActiveCommonDirs: ReadonlySet<string> | undefined;
  const getExternalActiveCommonDirs = Effect.fnUntraced(function* () {
    if (cachedExternalActiveCommonDirs !== undefined) return cachedExternalActiveCommonDirs;
    const discovered = new Set<string>();
    for (const root of canonicalActiveRoots) {
      for (const commonDir of yield* resolveWorkspaceGitCommonDirs(root)) {
        discovered.add(pathKey(platform, commonDir));
      }
    }
    cachedExternalActiveCommonDirs = discovered;
    return discovered;
  });

  const grantsToRemove: Array<string> = [];
  for (const candidate of candidates) {
    // 1. Cheap containment check against active projects and thread worktrees.
    if (
      canonicalActiveRoots.some((root) =>
        isSameOrInsidePath(platform, path, root, candidate.canonicalCommonDir),
      )
    ) {
      continue;
    }

    // 2. Check Git's own linked worktree list before walking unrelated projects/threads.
    const commonDirExists = yield* fs
      .exists(candidate.canonicalCommonDir)
      .pipe(Effect.orElseSucceed(() => true));
    if (commonDirExists) {
      const nulOutput = yield* runGit([
        "--git-dir",
        candidate.canonicalCommonDir,
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]);
      const rawOutput =
        nulOutput ??
        (yield* runGit([
          "--git-dir",
          candidate.canonicalCommonDir,
          "worktree",
          "list",
          "--porcelain",
        ]));
      if (rawOutput === null) continue;

      let hasRemainingLinkedWorktree = false;
      for (const entry of parseWorktreeListPorcelain(rawOutput, nulOutput !== null)) {
        if (entry.prunable) {
          const stillPresent = yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true));
          if (!stillPresent) continue;
        }
        const canonicalEntryPath = yield* fs
          .realPath(entry.path)
          .pipe(Effect.orElseSucceed(() => path.resolve(entry.path)));
        if (!isSameOrInsidePath(platform, path, canonicalEntryPath, candidate.canonicalCommonDir)) {
          hasRemainingLinkedWorktree = true;
          break;
        }
      }
      if (hasRemainingLinkedWorktree) continue;
    }

    // 3. Verify no active project or thread worktree references this common dir externally.
    const externalActive = yield* getExternalActiveCommonDirs();
    if (externalActive.has(candidate.key)) continue;

    grantsToRemove.push(formatReadFileGrant(candidate.canonicalCommonDir));
    if (candidate.rawCommonDir !== candidate.canonicalCommonDir) {
      grantsToRemove.push(formatReadFileGrant(candidate.rawCommonDir));
    }
  }

  if (grantsToRemove.length === 0) return;

  yield* Effect.forEach(
    input.configPaths,
    (configPath) =>
      updateAntigravityConfigGrants({
        configPath,
        remove: grantsToRemove,
        createIfMissing: false,
      }),
    { discard: true },
  );
});

export class AntigravityWorktreeGrants extends Context.Service<
  AntigravityWorktreeGrants,
  {
    readonly ensureForWorktree: (worktreePath: string) => Effect.Effect<void>;
    readonly resolveCommonDirsForDirectory: (
      dir: string,
      baseCwd?: string,
    ) => Effect.Effect<ReadonlyArray<string>>;
    readonly pruneIfUnused: (commonDirs: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly pruneForDirectory: (dir: string) => Effect.Effect<void>;
  }
>()("t3/provider/acp/AntigravityWorktreeGrants") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStoreV2.ProjectionStoreV2;

  const provideIo = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );

  const pruneWithConfigPaths = Effect.fn("AntigravityWorktreeGrants.pruneWithConfigPaths")(
    function* (configPaths: ReadonlyArray<string>, commonDirs: ReadonlyArray<string>) {
      if (configPaths.length === 0 || commonDirs.length === 0) return;

      // Fail safe if active project or thread metadata cannot be read.
      const [activeProjectRoots, activeThreadWorktreePaths] = yield* Effect.all([
        projects.listShells().pipe(
          Effect.map((shells) => shells.map((shell) => shell.workspaceRoot)),
          Effect.option,
        ),
        projections.getThreadWorktreePaths({ includeArchived: true }).pipe(
          Effect.map((rows) => rows.map((row) => row.worktreePath)),
          Effect.option,
        ),
      ]);
      if (Option.isNone(activeProjectRoots) || Option.isNone(activeThreadWorktreePaths)) {
        return;
      }

      yield* provideIo(
        pruneUnusedGrantsAcrossProfiles({
          configPaths,
          commonDirs,
          activeRoots: [...activeProjectRoots.value, ...activeThreadWorktreePaths.value],
        }),
      );
    },
  );

  return AntigravityWorktreeGrants.of({
    ensureForWorktree: Effect.fn("AntigravityWorktreeGrants.ensureForWorktree")(function* (
      worktreePath: string,
    ) {
      const configPaths = yield* provideIo(discoverAntigravityProfileConfigPaths(config.stateDir));
      if (configPaths.length === 0) return;
      const commonDirs = yield* provideIo(resolveWorkspaceGitCommonDirs(worktreePath));
      const grants = formatSafeReadFileGrants(commonDirs);
      if (grants.length === 0) return;
      yield* Effect.forEach(
        configPaths,
        (configPath) =>
          provideIo(
            updateAntigravityConfigGrants({
              configPath,
              add: grants,
              createIfMissing: true,
            }),
          ),
        { discard: true },
      );
    }),
    resolveCommonDirsForDirectory: Effect.fn(
      "AntigravityWorktreeGrants.resolveCommonDirsForDirectory",
    )(function* (dir: string, baseCwd?: string) {
      const configPaths = yield* provideIo(discoverAntigravityProfileConfigPaths(config.stateDir));
      if (configPaths.length === 0) return [] as ReadonlyArray<string>;
      const targetDir = baseCwd === undefined ? dir : path.resolve(baseCwd, dir);
      return yield* provideIo(discoverGitCommonDirs(targetDir, { externalOnly: false }));
    }),
    pruneIfUnused: Effect.fn("AntigravityWorktreeGrants.pruneIfUnused")(function* (
      commonDirs: ReadonlyArray<string>,
    ) {
      if (commonDirs.length === 0) return;
      const configPaths = yield* provideIo(discoverAntigravityProfileConfigPaths(config.stateDir));
      yield* pruneWithConfigPaths(configPaths, commonDirs);
    }),
    pruneForDirectory: Effect.fn("AntigravityWorktreeGrants.pruneForDirectory")(function* (
      dir: string,
    ) {
      const configPaths = yield* provideIo(discoverAntigravityProfileConfigPaths(config.stateDir));
      if (configPaths.length === 0) return;
      const commonDirs = yield* provideIo(discoverGitCommonDirs(dir, { externalOnly: false }));
      yield* pruneWithConfigPaths(configPaths, commonDirs);
    }),
  });
});

export const layer = Layer.effect(AntigravityWorktreeGrants, make);
