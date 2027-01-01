import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

const GLOBAL_AGENTS_DIR_NAME = ".agents";
export const GLOBAL_AGENTS_MD_MAX_BYTES = 32 * 1024;
export const GLOBAL_AGENTS_INSTRUCTIONS_OPEN =
  '<user_global_instructions source="~/.agents/AGENTS.md">';
export const GLOBAL_AGENTS_INSTRUCTIONS_CLOSE = "</user_global_instructions>";

const utf8Encoder = new TextEncoder();

function readEnvValue(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  name: string,
): { readonly present: boolean; readonly value: string } {
  if (platform !== "win32") {
    if (!Object.hasOwn(environment, name) || environment[name] === undefined) {
      return { present: false, value: "" };
    }
    return { present: true, value: environment[name].trim() };
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toLowerCase() === lower) {
      if (value === undefined) return { present: false, value: "" };
      return { present: true, value: value.trim() };
    }
  }
  return { present: false, value: "" };
}

/**
 * Resolves the user's home directory from a provider environment across macOS, Linux, and Windows.
 * Explicitly cleared `HOME: ""` (or `USERPROFILE: ""` on Windows) isolates from the host home.
 */
export function resolveUserHomeDirectory(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  fallbackHome?: string,
): string | undefined {
  const home = readEnvValue(platform, environment, "HOME");
  if (platform === "win32") {
    const userProfile = readEnvValue(platform, environment, "USERPROFILE");
    if (userProfile.present) return userProfile.value.length > 0 ? userProfile.value : undefined;
    const homeDrive = readEnvValue(platform, environment, "HOMEDRIVE").value;
    const homePath = readEnvValue(platform, environment, "HOMEPATH").value;
    if (homeDrive.length > 0 && homePath.length > 0) return `${homeDrive}${homePath}`;
    if (home.present) return home.value.length > 0 ? home.value : undefined;
    const fallback = fallbackHome?.trim() ?? "";
    return fallback.length > 0 ? fallback : undefined;
  }
  if (home.present) return home.value.length > 0 ? home.value : undefined;
  const fallback = fallbackHome?.trim() ?? "";
  return fallback.length > 0 ? fallback : undefined;
}

export function resolveGlobalAgentsPaths(path: Path.Path, userHome: string) {
  const agentsDir = path.join(userHome, GLOBAL_AGENTS_DIR_NAME);
  return {
    agentsDir,
    agentsMdPath: path.join(agentsDir, "AGENTS.md"),
    skillsDirPath: path.join(agentsDir, "skills"),
  } as const;
}

function normalizeInstructionText(content: string): string {
  return content.replaceAll("\r\n", "\n").trim();
}

export function formatGlobalAgentInstructions(content: string): string {
  return `${GLOBAL_AGENTS_INSTRUCTIONS_OPEN}\n${content}\n${GLOBAL_AGENTS_INSTRUCTIONS_CLOSE}`;
}

export const readBoundedTextFile = Effect.fn("GlobalAgentInstructions.readBoundedTextFile")(
  function* (
    fileSystem: FileSystem.FileSystem,
    filePath: string,
    maxBytes = GLOBAL_AGENTS_MD_MAX_BYTES,
  ) {
    const info = yield* fileSystem.stat(filePath);
    if (info.type !== "File" || Number(info.size) <= 0) return undefined;
    const chunks = yield* Stream.runCollect(
      fileSystem.stream(filePath, { bytesToRead: maxBytes + 1 }),
    );
    const bytes = Buffer.concat(chunks);
    const truncated = bytes.length > maxBytes;
    const content = new TextDecoder()
      .decode(truncated ? bytes.subarray(0, maxBytes) : bytes, {
        stream: truncated,
      })
      .trim();
    return content.length > 0 ? content : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * Returns true if any candidate file points to the same real path as `targetPath`
 * or has equal normalized text content (so providers avoid duplicate injection).
 */
export const matchesExistingInstructionFile = Effect.fn(
  "GlobalAgentInstructions.matchesExistingInstructionFile",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly targetPath: string;
  readonly targetContent?: string | undefined;
  readonly candidatePaths: ReadonlyArray<string>;
  readonly maxBytes?: number;
}): Effect.fn.Return<boolean> {
  if (input.candidatePaths.length === 0) return false;
  const maxBytes = input.maxBytes ?? GLOBAL_AGENTS_MD_MAX_BYTES;
  const resolveCanonical = (filePath: string) =>
    input.fileSystem
      .realPath(filePath)
      .pipe(Effect.orElseSucceed(() => input.path.resolve(filePath)));

  const targetRealPath = yield* resolveCanonical(input.targetPath);
  let normalizedTarget: string | undefined =
    input.targetContent === undefined ? undefined : normalizeInstructionText(input.targetContent);

  for (const candidatePath of input.candidatePaths) {
    const candidateInfo = yield* input.fileSystem
      .stat(candidatePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (candidateInfo?.type !== "File") continue;

    const candidateRealPath = yield* resolveCanonical(candidatePath);
    if (candidateRealPath === targetRealPath) return true;

    if (normalizedTarget === undefined) {
      const targetText = yield* readBoundedTextFile(input.fileSystem, input.targetPath, maxBytes);
      if (targetText === undefined) return false;
      normalizedTarget = normalizeInstructionText(targetText);
    }
    const candidateText = yield* readBoundedTextFile(input.fileSystem, candidatePath, maxBytes);
    if (
      candidateText !== undefined &&
      normalizeInstructionText(candidateText) === normalizedTarget
    ) {
      return true;
    }
  }
  return false;
});

/**
 * Reads `~/.agents/AGENTS.md` formatted for injection, returning `undefined` when absent, empty,
 * or already covered by one of the provider's native global instruction files (via symlink or equal content).
 */
export const readGlobalAgentInstructions = Effect.fn(
  "GlobalAgentInstructions.readGlobalAgentInstructions",
)(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly environment: NodeJS.ProcessEnv;
    readonly homeDirectory: string;
    readonly nativeInstructionPaths?:
      | ReadonlyArray<string>
      | ((userHome: string) => ReadonlyArray<string>);
    readonly maxBytes?: number;
  }) {
    const userHome = resolveUserHomeDirectory(
      input.platform,
      input.environment,
      input.homeDirectory,
    );
    if (!userHome) return undefined;
    const { agentsMdPath } = resolveGlobalAgentsPaths(input.path, userHome);
    const maxBytes = input.maxBytes ?? GLOBAL_AGENTS_MD_MAX_BYTES;
    const content = yield* readBoundedTextFile(input.fileSystem, agentsMdPath, maxBytes);
    if (content === undefined) return undefined;

    const candidatePaths =
      typeof input.nativeInstructionPaths === "function"
        ? input.nativeInstructionPaths(userHome)
        : (input.nativeInstructionPaths ?? []);
    if (
      candidatePaths.length > 0 &&
      (yield* matchesExistingInstructionFile({
        fileSystem: input.fileSystem,
        path: input.path,
        targetPath: agentsMdPath,
        targetContent: content,
        candidatePaths,
        maxBytes,
      }))
    ) {
      return undefined;
    }

    return formatGlobalAgentInstructions(content);
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * Splits `text` into non-empty chunks where each chunk's UTF-8 byte length is at most `maxBytes`.
 * Prefers newline boundaries and never splits multi-byte characters or surrogate pairs.
 */
export function chunkTextByUtf8Bytes(text: string, maxBytes: number): ReadonlyArray<string> {
  if (text.length === 0 || maxBytes <= 0) return [];
  if (utf8Encoder.encode(text).length <= maxBytes) return [text];

  const chunks: Array<string> = [];
  const pushOversizedLine = (line: string) => {
    let part = "";
    let partBytes = 0;
    for (const char of line) {
      const charBytes = utf8Encoder.encode(char).length;
      if (partBytes + charBytes > maxBytes && part.length > 0) {
        chunks.push(part);
        part = char;
        partBytes = charBytes;
      } else {
        part += char;
        partBytes += charBytes;
      }
    }
    if (part.length > 0) chunks.push(part);
  };

  let current: string | undefined;
  let currentBytes = 0;
  for (const line of text.split("\n")) {
    const lineBytes = utf8Encoder.encode(line).length;
    if (current === undefined) {
      if (lineBytes <= maxBytes) {
        current = line;
        currentBytes = lineBytes;
      } else {
        pushOversizedLine(line);
      }
      continue;
    }
    if (currentBytes + 1 + lineBytes <= maxBytes) {
      current = `${current}\n${line}`;
      currentBytes += 1 + lineBytes;
    } else {
      chunks.push(current);
      if (lineBytes <= maxBytes) {
        current = line;
        currentBytes = lineBytes;
      } else {
        current = undefined;
        currentBytes = 0;
        pushOversizedLine(line);
      }
    }
  }
  if (current !== undefined && current.length > 0) chunks.push(current);
  return chunks;
}
