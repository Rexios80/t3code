// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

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

/**
 * Prepares a non-destructive shim root (`<stateDir>/providers/claude/agents-skills/<hash>/.claude/skills`)
 * linked to `~/.agents/skills` so Claude Code loads global `~/.agents/skills` via `--add-dir`
 * without modifying `~/.claude/skills`.
 */
export const prepareClaudeSharedAgentsSkillsRoot = Effect.fn("prepareClaudeSharedAgentsSkillsRoot")(
  function* (input: {
    readonly stateDir: string;
    readonly configDirPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly launchArgs?: string;
    readonly platform: NodeJS.Platform;
    readonly homeDirectory: string;
  }): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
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
    return yield* Effect.gen(function* () {
      const existingTarget = yield* fileSystem
        .readLink(linkPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (existingTarget !== undefined) {
        if (targetMatches(existingTarget)) return shimRoot;
        yield* fileSystem.remove(linkPath);
      } else {
        const existingStat = yield* fileSystem
          .lstat(linkPath)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (existingStat !== undefined) return undefined;
      }
      yield* fileSystem.makeDirectory(linkParent, { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(sharedSkillsDir, linkPath, linkType),
        catch: (cause) => new ClaudeSharedSkillsShimError({ linkPath, cause }),
      }).pipe(
        Effect.catchIf(
          (error) => isEexistError(error.cause),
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
      return shimRoot;
    }).pipe(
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
