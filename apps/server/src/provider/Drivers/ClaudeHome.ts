// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, Windows needs junctions, and Claude SDK PreToolUse hooks run outside Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Claude SDK PreToolUse hooks run outside Effect.
import * as NodePath from "node:path";

import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import {
  resolveGlobalAgentsPaths,
  resolveUserHomeDirectory,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { claudeSettingSources, readClaudeSettingsEnv } from "./ClaudeSkills.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = baseEnv ?? process.env;
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config);
  return {
    ...resolvedBaseEnv,
    // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
});

// A Claude Code session that launched T3 exports these. A claude spawned with them acts as part of
// that session: its session id, messaging socket and token, and effort.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

/**
 * Base env for the Claude processes R5 Code runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so R5 Code applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const baseEnvironment: NodeJS.ProcessEnv = {
    ...hostEnvironment,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    // Undocumented. Without it Claude Code does not declare MCP Apps support to MCP servers, and
    // servers that check for it leave out their app-only tools.
    CLAUDE_CODE_MCP_APPS_HOST: "1",
  };
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete baseEnvironment[name];
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (R5 Code itself, VS Code) would run as Node and exit.
  delete baseEnvironment.ELECTRON_RUN_AS_NODE;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instanceEnvironment, baseEnvironment),
  );
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const settingsEntrypoint = (yield* readClaudeSettingsEnv(config, undefined, environment))
    .CLAUDE_CODE_ENTRYPOINT;
  return settingsEntrypoint
    ? { ...environment, CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint }
    : environment;
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home or its ownership cannot be verified.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      const uid = yield* HostProcess.UserId;
      if (root === cwd || root === (yield* HostProcess.HomeDirectory) || uid === undefined)
        return cwd;
      // Claude checks the directory itself and the two entries within it. Only .claude is optional.
      const local = path.join(root, ".claude");
      for (const entry of [root, path.join(root, ".git"), local]) {
        const stat = entry === root ? fileSystem.stat(entry) : fileSystem.lstat(entry);
        const owned = yield* stat.pipe(
          Effect.match({
            onFailure: (error) => entry === local && error.reason._tag === "NotFound",
            onSuccess: (info) => Option.contains(info.uid, uid),
          }),
        );
        if (!owned) return cwd;
      }
      return root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export const decodeClaudeEnvSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

// Highest precedence first, including the main checkout's local settings for linked worktrees.
export const claudeProjectSettingsPaths = Effect.fn("claudeProjectSettingsPaths")(function* (
  cwd: string | null,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sources?: readonly string[],
) {
  if (cwd === null) return [];
  const project =
    sources === undefined || sources.includes("project")
      ? [path.join(cwd, ".claude", "settings.json")]
      : [];
  if (sources !== undefined && !sources.includes("local")) return project;
  const local = yield* claudeLocalSettingsDirectory(cwd).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  return [
    path.join(local, ".claude", "settings.local.json"),
    ...(local === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
    ...project,
  ];
});

// Only identify the credential. Project env must never be applied to machine-wide probes.
export const readClaudeProjectOAuthToken = Effect.fn("readClaudeProjectOAuthToken")(function* (
  cwd: string | null,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sources: readonly string[],
) {
  for (const file of yield* claudeProjectSettingsPaths(cwd, fileSystem, path, sources)) {
    const raw = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) continue;
    const settings = decodeClaudeEnvSettings(raw);
    const token =
      settings._tag === "Some" ? settings.value.env?.CLAUDE_CODE_OAUTH_TOKEN : undefined;
    if (typeof token === "string") return token;
  }
  return undefined;
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
    // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
    const canonicalHomePath = yield* fileSystem
      .realPath(resolvedHomePath)
      .pipe(Effect.orElseSucceed(() => resolvedHomePath));
    return `claude:home:${canonicalHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};

class ClaudeSharedSkillsShimError extends Schema.TaggedError<ClaudeSharedSkillsShimError>()(
  "ClaudeSharedSkillsShimError",
  { linkPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Claude shared agents skills at ${this.linkPath}.`;
  }
}

/** Deterministic 16-hex key so instances with distinct homes do not clobber one shim directory. */
function hashShimKey(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function isSameTargetPath(platform: NodeJS.Platform, left: string, right: string): boolean {
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isEexistError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EEXIST";
}

function isEaccesError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EACCES";
}

export interface ClaudeSharedAgentsSkillsShim {
  readonly shimRoot: string;
  readonly shimRootRealPath: string;
  readonly sharedSkillsDir: string;
  readonly sharedSkillsRealPath: string;
}

const CLAUDE_FILE_WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;
const MAX_SYMLINK_HOPS = 40;
const CLAUDE_SHIM_WRITE_DENY_RESULT = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      "Writes to the read-only shared ~/.agents/skills directory and its Claude shim are blocked.",
  },
} as const;
const shimRootLocks = new Map<string, Semaphore.Semaphore>();

function getShimRootLock(key: string): Semaphore.Semaphore {
  let lock = shimRootLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    shimRootLocks.set(key, lock);
  }
  return lock;
}

function normalizeWindowsExtendedPath(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:/.test(value)) return value.slice(4);
  return value;
}

function uniqueProtectedPaths(
  shim: ClaudeSharedAgentsSkillsShim,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const unique: Array<string> = [];
  for (const candidate of [
    shim.shimRoot,
    shim.shimRootRealPath,
    shim.sharedSkillsDir,
    shim.sharedSkillsRealPath,
  ]) {
    const trimmed = normalizeWindowsExtendedPath(candidate.trim(), platform);
    if (trimmed.length === 0) continue;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  return unique;
}

function formatClaudeAbsoluteDenyGlob(
  targetPath: string,
  platform: NodeJS.Platform,
): string | undefined {
  const clean = normalizeWindowsExtendedPath(targetPath, platform);
  const normalized = clean.replaceAll("\\", "/").replace(/\/+$/, "");
  // `)` closes `Tool(...)` prematurely, and Windows UNC `//server/share` collides with Claude's `//` root syntax.
  if (normalized.includes(")")) return undefined;
  if (platform === "win32" && normalized.startsWith("//")) return undefined;
  const windowsDrive = /^([A-Za-z]):(\/.*)?$/.exec(normalized);
  if (windowsDrive !== null) {
    const drive = windowsDrive[1]!.toLowerCase();
    const rest = windowsDrive[2] ?? "";
    return `//${drive}${rest}/**`;
  }
  return `//${normalized.replace(/^\/+/, "")}/**`;
}

/**
 * Generates Claude `permissions.deny` rules blocking file writes to the shared `~/.agents/skills`
 * directory and its `--add-dir` shim root, including under `acceptEdits` mode.
 */
export function claudeSharedAgentsSkillsDenyRules(
  shim: ClaudeSharedAgentsSkillsShim,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const rules: Array<string> = [];
  for (const root of uniqueProtectedPaths(shim, platform)) {
    const glob = formatClaudeAbsoluteDenyGlob(root, platform);
    if (glob === undefined) continue;
    for (const tool of CLAUDE_FILE_WRITE_TOOLS) {
      rules.push(`${tool}(${glob})`);
    }
  }
  return rules;
}

function isPathAtOrInside(
  root: string,
  target: string,
  platform: NodeJS.Platform,
  pathApi: typeof NodePath.posix | typeof NodePath.win32,
): boolean {
  const normalize = (value: string) => {
    const resolved = pathApi.resolve(normalizeWindowsExtendedPath(value, platform));
    const trimmed =
      resolved.length > 1 && resolved.endsWith(pathApi.sep) ? resolved.slice(0, -1) : resolved;
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const normalizedRoot = normalize(root);
  const normalizedTarget = normalize(target);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(pathApi.sep)
    ? normalizedRoot
    : `${normalizedRoot}${pathApi.sep}`;
  return normalizedTarget.startsWith(prefix);
}

async function resolveCanonicalTargetPath(
  target: string,
  pathApi: typeof NodePath.posix | typeof NodePath.win32,
): Promise<{ readonly path: string } | { readonly failClosed: true } | undefined> {
  let current = target;
  let hops = 0;
  for (;;) {
    const tail: Array<string> = [];
    let candidate = current;
    let followedSymlink = false;
    for (;;) {
      try {
        const real = await NodeFSP.realpath(candidate);
        return { path: tail.length === 0 ? real : pathApi.join(real, ...tail.reverse()) };
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code === "ELOOP") return { failClosed: true };
        if (code !== "ENOENT") return undefined;
        // Follow dangling symlinks so writes through `link -> ~/.agents/skills/new.md` cannot bypass the guard.
        const linkTarget = await NodeFSP.readlink(candidate).catch(() => undefined);
        if (linkTarget !== undefined) {
          hops += 1;
          if (hops > MAX_SYMLINK_HOPS) return { failClosed: true };
          const resolvedLink = pathApi.resolve(pathApi.dirname(candidate), linkTarget);
          current =
            tail.length === 0 ? resolvedLink : pathApi.join(resolvedLink, ...tail.reverse());
          followedSymlink = true;
          break;
        }
        const parent = pathApi.dirname(candidate);
        if (parent === candidate) return undefined;
        tail.push(pathApi.basename(candidate));
        candidate = parent;
      }
    }
    if (!followedSymlink) return undefined;
  }
}

/**
 * `PreToolUse` guard that blocks `Edit`, `Write`, and `NotebookEdit` targeting the shared
 * `~/.agents/skills` directory or its `--add-dir` shim root, even when `--settings <path>`
 * prevents merging inline `permissions.deny` rules or when a symlink/relative path is used.
 */
export function makeClaudeSharedAgentsSkillsWriteGuard(input: {
  readonly shim: ClaudeSharedAgentsSkillsShim;
  readonly cwd: string | null;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): HookCallback {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const protectedRoots = uniqueProtectedPaths(input.shim, platform);
  const userHome = resolveUserHomeDirectory(platform, input.environment ?? {}, NodeOS.homedir());

  return async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const toolName = hookInput.tool_name;
    if (toolName !== "Edit" && toolName !== "Write" && toolName !== "NotebookEdit") {
      return {};
    }
    const toolInput = hookInput.tool_input;
    if (typeof toolInput !== "object" || toolInput === null) return {};
    const rawPath =
      toolName === "NotebookEdit"
        ? "notebook_path" in toolInput
          ? toolInput.notebook_path
          : undefined
        : "file_path" in toolInput
          ? toolInput.file_path
          : undefined;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) return {};

    const trimmedPath = normalizeWindowsExtendedPath(rawPath.trim(), platform);
    const expanded = userHome ? expandHomePath(trimmedPath, userHome) : trimmedPath;
    const baseCwd =
      typeof hookInput.cwd === "string" && hookInput.cwd.length > 0
        ? hookInput.cwd
        : (input.cwd ?? ".");
    const resolvedTarget = pathApi.resolve(baseCwd, expanded);
    const matchesProtected = (candidate: string) =>
      protectedRoots.some((root) => isPathAtOrInside(root, candidate, platform, pathApi));

    if (matchesProtected(resolvedTarget)) return CLAUDE_SHIM_WRITE_DENY_RESULT;

    const canonical = await resolveCanonicalTargetPath(resolvedTarget, pathApi);
    if (
      canonical !== undefined &&
      ("failClosed" in canonical || matchesProtected(canonical.path))
    ) {
      return CLAUDE_SHIM_WRITE_DENY_RESULT;
    }

    return {};
  };
}

/**
 * Prepares `<stateDir>/providers/claude/agents-skills/<hash>/.claude/skills` linked to `~/.agents/skills`
 * for Claude `--add-dir`, sweeping unexpected entries and locking the shim directories to `0o500` on POSIX.
 */
export const prepareClaudeSharedAgentsSkillsRoot = Effect.fn("prepareClaudeSharedAgentsSkillsRoot")(
  function* (input: {
    readonly stateDir: string;
    readonly configDirPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly launchArgs?: string;
    readonly platform: NodeJS.Platform;
    readonly homeDirectory: string;
  }): Effect.fn.Return<
    ClaudeSharedAgentsSkillsShim | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    if (!claudeSettingSources(input.launchArgs).includes("user")) return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userHome = resolveUserHomeDirectory(
      input.platform,
      input.environment,
      input.homeDirectory,
    );
    if (!userHome) return undefined;
    const sharedSkillsDir = resolveGlobalAgentsPaths(path, userHome).skillsDirPath;
    const sharedInfo = yield* fileSystem
      .stat(sharedSkillsDir)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (sharedInfo?.type !== "Directory") return undefined;

    const nativeSkillsDir = path.join(input.configDirPath, "skills");
    const [sharedReal, nativeReal] = yield* Effect.all([
      fileSystem
        .realPath(sharedSkillsDir)
        .pipe(Effect.orElseSucceed(() => path.resolve(sharedSkillsDir))),
      fileSystem.realPath(nativeSkillsDir).pipe(Effect.orElseSucceed(() => undefined)),
    ]);
    if (nativeReal !== undefined && isSameTargetPath(input.platform, nativeReal, sharedReal)) {
      return undefined;
    }

    const normalizedKeyInput = input.platform === "win32" ? sharedReal.toLowerCase() : sharedReal;
    const shimRoot = path.join(
      input.stateDir,
      "providers",
      "claude",
      "agents-skills",
      hashShimKey(normalizedKeyInput),
    );
    const linkParent = path.join(shimRoot, ".claude");
    const linkPath = path.join(linkParent, "skills");
    const linkType = input.platform === "win32" ? "junction" : "dir";
    const resolvedSharedSkillsDir = path.resolve(sharedSkillsDir);
    const targetMatches = (existingTarget: string) =>
      isSameTargetPath(
        input.platform,
        path.resolve(linkParent, existingTarget),
        resolvedSharedSkillsDir,
      );
    const chmodIfPosix = (target: string, mode: number) =>
      input.platform === "win32" ? Effect.void : fileSystem.chmod(target, mode);
    const lockShimDirectories = Effect.gen(function* () {
      if (input.platform === "win32") return;
      const parentStat = yield* fileSystem
        .lstat(linkParent)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (parentStat?.type === "Directory") {
        yield* fileSystem.chmod(linkParent, 0o500).pipe(Effect.ignore);
      }
      const rootStat = yield* fileSystem
        .lstat(shimRoot)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (rootStat?.type === "Directory") {
        yield* fileSystem.chmod(shimRoot, 0o500).pipe(Effect.ignore);
      }
    });

    const lockKey = input.platform === "win32" ? shimRoot.toLowerCase() : shimRoot;
    const shimLock = getShimRootLock(lockKey);

    return yield* shimLock
      .withPermits(1)(
        Effect.gen(function* () {
          const rootStat = yield* fileSystem
            .lstat(shimRoot)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (rootStat !== undefined && rootStat.type !== "Directory") return undefined;

          const parentStat = yield* fileSystem
            .lstat(linkParent)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (parentStat !== undefined && parentStat.type !== "Directory") return undefined;

          const existingTarget = yield* fileSystem
            .readLink(linkPath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (existingTarget === undefined) {
            const existingStat = yield* fileSystem
              .lstat(linkPath)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (existingStat !== undefined) return undefined;
          }

          const rootEntries =
            rootStat === undefined ? [] : yield* fileSystem.readDirectory(shimRoot);
          const unexpectedRootEntries = rootEntries.filter((entry) => entry !== ".claude");
          const parentEntries =
            parentStat === undefined ? [] : yield* fileSystem.readDirectory(linkParent);
          const unexpectedParentEntries = parentEntries.filter((entry) => entry !== "skills");

          const needsCreate = rootStat === undefined || parentStat === undefined;
          const needsSweep = unexpectedRootEntries.length > 0 || unexpectedParentEntries.length > 0;
          const needsLink = existingTarget === undefined || !targetMatches(existingTarget);

          if (needsCreate || needsSweep || needsLink) {
            yield* Effect.gen(function* () {
              if (rootStat !== undefined) yield* chmodIfPosix(shimRoot, 0o700);
              if (parentStat !== undefined) yield* chmodIfPosix(linkParent, 0o700);
              yield* fileSystem.makeDirectory(linkParent, { recursive: true, mode: 0o700 });
              yield* chmodIfPosix(shimRoot, 0o700);
              yield* chmodIfPosix(linkParent, 0o700);

              for (const entry of unexpectedRootEntries) {
                yield* fileSystem.remove(path.join(shimRoot, entry), {
                  recursive: true,
                  force: true,
                });
              }
              for (const entry of unexpectedParentEntries) {
                yield* fileSystem.remove(path.join(linkParent, entry), {
                  recursive: true,
                  force: true,
                });
              }

              if (needsLink) {
                if (existingTarget !== undefined) {
                  yield* fileSystem.remove(linkPath, { force: true });
                }
                yield* Effect.tryPromise({
                  try: () => NodeFSP.symlink(resolvedSharedSkillsDir, linkPath, linkType),
                  catch: (cause) => new ClaudeSharedSkillsShimError({ linkPath, cause }),
                }).pipe(
                  Effect.catchIf(
                    (error) => isEexistError(error.cause) || isEaccesError(error.cause),
                    (error) =>
                      fileSystem.readLink(linkPath).pipe(
                        Effect.orElseSucceed(() => undefined),
                        Effect.flatMap((concurrentTarget) =>
                          concurrentTarget !== undefined && targetMatches(concurrentTarget)
                            ? Effect.void
                            : Effect.fail(error),
                        ),
                      ),
                  ),
                );
              }
            }).pipe(Effect.ensuring(lockShimDirectories));
          } else if (
            input.platform !== "win32" &&
            ((rootStat.mode & 0o777) !== 0o500 || (parentStat.mode & 0o777) !== 0o500)
          ) {
            yield* lockShimDirectories;
          }

          // Verify clean post-state before exposing the shim to --add-dir.
          const verifiedRootEntries = yield* fileSystem.readDirectory(shimRoot);
          const verifiedParentEntries = yield* fileSystem.readDirectory(linkParent);
          const verifiedTarget = yield* fileSystem
            .readLink(linkPath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (
            verifiedRootEntries.length !== 1 ||
            verifiedRootEntries[0] !== ".claude" ||
            verifiedParentEntries.length !== 1 ||
            verifiedParentEntries[0] !== "skills" ||
            verifiedTarget === undefined ||
            !targetMatches(verifiedTarget)
          ) {
            return undefined;
          }

          const shimRootRealPath = yield* fileSystem
            .realPath(shimRoot)
            .pipe(Effect.orElseSucceed(() => path.resolve(shimRoot)));
          return {
            shimRoot,
            shimRootRealPath,
            sharedSkillsDir: resolvedSharedSkillsDir,
            sharedSkillsRealPath: sharedReal,
          };
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not prepare Claude ~/.agents/skills shim directory.", {
            linkPath,
            sharedSkillsDir,
            error,
          }).pipe(Effect.as(undefined)),
        ),
      );
  },
);
