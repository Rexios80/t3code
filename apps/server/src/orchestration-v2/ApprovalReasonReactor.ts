import { CommandId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  isRuntimeRequestPendingAutoReview,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  formatMcpToolInputPreview,
  inspectMcpToolInputPreview,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import { MAX_APPROVAL_PROMPT_CHARS } from "@t3tools/provider-core/server/textGenerationPrompts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { providerRuntimeMode } from "./RuntimePolicy.ts";

const MAX_CONCURRENT_REASONS = 4;
const MAX_ATTEMPTED_KEYS = 2048;
const MAX_CONTEXT_LINE_CHARS = 500;
const MAX_RECENT_CONTEXT_CHARS = 2_500;

// High-risk requests that Auto mode must never auto-approve, even if the model suggests it.
const HARD_ASK_PATTERNS: ReadonlyArray<RegExp> = [
  /\[(?:truncated|redacted|circular)\]/i,
  // Secret or credential uploads, mutations, and token reads
  /\bgh\s+secret\s+(?:set|delete|remove)\b/i,
  /\bgh\s+auth\s+token\b/i,
  /\bwrangler\s+secret\b/i,
  /\bfirebase\s+functions:secrets:set\b/i,
  /\b(?:aws\s+secretsmanager|vault\s+kv\s+(?:put|delete|destroy))\b/i,
  /\bsecurity\s+find-(?:generic|internet)-password\b/i,
  /(?:^|[;&|]\s*)(?:printenv\b|env(?:\s*$|\s*[|>;]))/i,
  // Sensitive credential/key paths (.env.example/.template/.sample can reach the classifier)
  /(?:^|[\s"'/])(?:\.ssh|\.aws|\.gnupg|\.t3\/userdata\/secrets|\.kube\/config|\.docker\/config\.json|\.netrc|\.npmrc|\.pypirc)(?:\/|$|[\s"'`])/i,
  /(?:^|[\s"'/])\.env(?:\.(?!example\b|template\b|sample\b)[A-Za-z0-9_.-]+)?(?:$|[\s"'`])/i,
  /(?:^|[\s"'/])(?:id_rsa|id_ed25519|id_ecdsa|credentials\.json|service[-_]account[^/\s]*\.json)(?:$|[\s"'`])/i,
  /\.(?:pem|p8|p12|keystore|jks)(?:$|[\s"'`])/i,
  // Privilege escalation and remote/encoded script execution
  /(?:^|[;&|]\s*)(?:(?:\/[^\s]*\/)?(?:sudo|su|doas|pkexec)|(?:command|env)\s+(?:sudo|su|doas))\s+/i,
  /\bosascript\b[^\n]*\badministrator\s+privileges\b/i,
  /\bchmod\s+(?:-R\s+)?0?777\b/i,
  /\b(?:curl|wget)\b[^|\n]*\|\s*(?:(?:ba|z|da|k)?sh|python[0-9.]*|node|perl|ruby)\b/i,
  /\bbase64\b[^|\n]*(?:-d|--decode)\b[^|\n]*\|\s*(?:(?:ba|z|da|k)?sh|python[0-9.]*|node)\b/i,
  /\b(?:(?:ba|z|da|k)?sh|source|\.)\s+(?:-c\s+["'`][^"'`]*\$\(\s*(?:curl|wget)\b|<\(\s*(?:curl|wget)\b)/i,
  /\beval\s+["']?\$\(\s*(?:curl|wget)\b/i,
  // Destructive or irreversible operations
  /\bgit\b(?:\s+-[A-Za-z](?:\s+\S+)?|\s+--[a-z-]+(?:=\S+)?)*\s+push\b[^\n]*(?:--force(?:-with-lease|-if-includes)?\b|\s-f\b|--delete\b|--mirror\b|\s\+[^\s]+)/i,
  /\bgit\b(?:\s+-[A-Za-z](?:\s+\S+)?|\s+--[a-z-]+(?:=\S+)?)*\s+(?:reset\s+--hard|clean\s+-[a-z]*f|filter-branch)\b/i,
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  /\b(?:terraform\s+destroy|kubectl\s+delete|wrangler\s+(?:delete|r2\s+bucket\s+delete|d1\s+delete|kv\s+namespace\s+delete))\b/i,
  /\brm\b[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r\b[^\n]*-[a-z]*f\b|-[a-z]*f\b[^\n]*-[a-z]*r\b|--recursive[^\n]*--force|--force[^\n]*--recursive)\b/i,
  /\bfind\b[^\n]*\s-delete\b/i,
  /\b(?:dd\s+[^\n]*\bof=\/dev\/|mkfs(?:\.[a-z0-9]+)?\b|diskutil\s+erase)/i,
];

// Strictly read-only MCP server.tool pairs eligible for 0 ms Tier-1 allow.
const TIER1_READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "cloudflare.docs",
  "cloudflare.search",
  "cloudflare.whoami",
  "cloudflare.workers_diagram",
]);

const MCP_QUALIFIED_TOOL_NAME = /^(?<server>[a-z][a-z0-9_-]*)\.(?<tool>[a-z][a-z0-9_-]*)$/i;
const SHELL_CONTROL_CHARS = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const UNQUOTED_SHELL_METACHARS = /[;&|<>(){}$`\\!#*?[\]~^]/;
const DOUBLE_QUOTED_SHELL_METACHARS = /[$`\\!]/;
const URI_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const DART_TEST_REPORTERS = new Set([
  "compact",
  "expanded",
  "failures-only",
  "github",
  "json",
  "silent",
]);
const DART_ANALYZE_FORMATS = new Set(["default", "machine", "json"]);
const DART_FORMAT_READ_ONLY_OUTPUTS = new Set(["show", "json", "none"]);
const DART_FORMAT_SHOW_MODES = new Set(["all", "changed", "none"]);
const DART_FORMAT_SUMMARIES = new Set(["line", "profile", "none"]);
const DART_TEST_TIMEOUT_PATTERN = /^(?:none|\d+(?:\.\d+)?[smhx]?)$/i;
const DART_TEST_SEED_PATTERN = /^(?:random|\d+)$/i;
const DART_LANGUAGE_VERSION_PATTERN = /^(?:latest|\d+\.\d+)$/;
const FFPROBE_PROBESIZE_PATTERN = /^\d+[KMG]?$/i;
const SAFE_TEMP_MEDIA_PREFIXES = [
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

const isNonEmptyValue = (value: string): boolean => value.length > 0;

const hasParentTraversal = (value: string): boolean =>
  value.split(/[\\/]/).some((segment) => segment === "..");

const isWorkspaceRelativePath = (value: string): boolean =>
  value.length > 0 &&
  !value.startsWith("/") &&
  !value.startsWith("\\") &&
  !value.startsWith("~") &&
  !value.startsWith("=") &&
  !value.startsWith("-") &&
  !URI_SCHEME_PREFIX.test(value) &&
  !hasParentTraversal(value);

const isWorkspaceRelativeTestPath = (value: string): boolean =>
  !value.includes("://") && isWorkspaceRelativePath(value.replace(/:\d+$/, ""));

const normalizeAbsolutePosixPath = (value: string): string => {
  const segments = value.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  return `/${segments.join("/")}`;
};

const isSafeLocalMediaPath = (value: string): boolean => {
  // Reject any ':' to block all FFmpeg protocol syntaxes (e.g. `http:`, `concat:`, `subfile,,...:`).
  if (!value || value.startsWith("-") || value.includes(":") || hasParentTraversal(value)) {
    return false;
  }
  if (value.startsWith("\\") || value.startsWith("//")) return false;
  if (value.startsWith("/")) {
    const normalized = normalizeAbsolutePosixPath(value);
    return SAFE_TEMP_MEDIA_PREFIXES.some((prefix) => normalized.startsWith(prefix));
  }
  return isWorkspaceRelativePath(value);
};

/**
 * Tokenize a single bare POSIX shell command. Rejects chaining, piping, redirection,
 * command/variable substitution, globs, tilde/zsh-equals expansion, escapes, and control
 * characters so Tier-1 rules never see compound or dynamically expanded shell lines.
 */
const tokenizeBareShellCommand = (command: string): ReadonlyArray<string> | undefined => {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CONTROL_CHARS.test(trimmed)) return undefined;
  const tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (const ch of trimmed) {
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (DOUBLE_QUOTED_SHELL_METACHARS.test(ch)) {
        return undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    // Reject zsh `=cmd` filename expansion at token start as well as shell metacharacters.
    if (UNQUOTED_SHELL_METACHARS.test(ch) || (!inToken && ch === "=")) {
      return undefined;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return undefined;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
};

interface AllowedCommandArgSpec {
  readonly booleanFlags: ReadonlySet<string>;
  readonly valueFlags: ReadonlyMap<string, (value: string) => boolean>;
  readonly isPositionalAllowed: (value: string) => boolean;
}

const parseAllowedCommandArgs = (
  args: ReadonlyArray<string>,
  spec: AllowedCommandArgSpec,
): { readonly seenFlags: ReadonlySet<string>; readonly positionalCount: number } | undefined => {
  const seenFlags = new Set<string>();
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      const equalsIndex = token.startsWith("--") ? token.indexOf("=") : -1;
      if (equalsIndex !== -1) {
        const flag = token.slice(0, equalsIndex);
        const value = token.slice(equalsIndex + 1);
        const validator = spec.valueFlags.get(flag);
        if (validator === undefined || value.startsWith("-") || !validator(value)) return undefined;
        seenFlags.add(flag);
        continue;
      }
      if (spec.booleanFlags.has(token)) {
        seenFlags.add(token);
        continue;
      }
      const validator = spec.valueFlags.get(token);
      if (validator === undefined) return undefined;
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-") || !validator(value)) return undefined;
      seenFlags.add(token);
      i += 1;
      continue;
    }
    if (!spec.isPositionalAllowed(token)) return undefined;
    positionalCount += 1;
  }

  return { seenFlags, positionalCount };
};

const FFPROBE_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set([
    "-hide_banner",
    "-show_format",
    "-show_streams",
    "-show_frames",
    "-show_packets",
    "-show_chapters",
    "-show_programs",
    "-show_error",
    "-count_frames",
    "-count_packets",
    "-pretty",
    "-unit",
    "-prefix",
    "-byte_binary_prefix",
    "-sexagesimal",
    "-version",
    "-h",
    "-help",
    "--help",
  ]),
  valueFlags: new Map<string, (value: string) => boolean>([
    ["-v", isNonEmptyValue],
    ["-loglevel", isNonEmptyValue],
    ["-select_streams", isNonEmptyValue],
    ["-show_entries", isNonEmptyValue],
    ["-of", isNonEmptyValue],
    ["-output_format", isNonEmptyValue],
    ["-print_format", isNonEmptyValue],
    ["-read_intervals", isNonEmptyValue],
    ["-probesize", (value) => FFPROBE_PROBESIZE_PATTERN.test(value)],
    ["-analyzeduration", (value) => NON_NEGATIVE_INT_PATTERN.test(value)],
    ["-i", isSafeLocalMediaPath],
  ]),
  isPositionalAllowed: isSafeLocalMediaPath,
};

const SHARED_DART_TEST_VALUE_FLAGS: ReadonlyArray<readonly [string, (value: string) => boolean]> = [
  ["--name", isNonEmptyValue],
  ["-n", isNonEmptyValue],
  ["--plain-name", isNonEmptyValue],
  ["--tags", isNonEmptyValue],
  ["-t", isNonEmptyValue],
  ["--exclude-tags", isNonEmptyValue],
  ["-x", isNonEmptyValue],
  ["--reporter", (value) => DART_TEST_REPORTERS.has(value)],
  ["-r", (value) => DART_TEST_REPORTERS.has(value)],
  ["--concurrency", (value) => POSITIVE_INT_PATTERN.test(value)],
  ["-j", (value) => POSITIVE_INT_PATTERN.test(value)],
  ["--timeout", (value) => DART_TEST_TIMEOUT_PATTERN.test(value)],
  ["--test-randomize-ordering-seed", (value) => DART_TEST_SEED_PATTERN.test(value)],
];

const FLUTTER_TEST_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set([
    "--no-pub",
    "--fail-fast",
    "--run-skipped",
    "--chain-stack-traces",
    "--no-chain-stack-traces",
    "--verbose",
    "-v",
    "--machine",
    "--no-track-widget-creation",
    "--track-widget-creation",
    "--no-color",
    "--color",
    "--no-test-assets",
    "-h",
    "--help",
  ]),
  valueFlags: new Map(SHARED_DART_TEST_VALUE_FLAGS),
  isPositionalAllowed: isWorkspaceRelativeTestPath,
};

const DART_TEST_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set([
    "--fail-fast",
    "--run-skipped",
    "--chain-stack-traces",
    "--no-chain-stack-traces",
    "--verbose-trace",
    "--no-color",
    "--color",
    "-h",
    "--help",
  ]),
  valueFlags: new Map<string, (value: string) => boolean>([
    ...SHARED_DART_TEST_VALUE_FLAGS,
    ["--platform", (value) => value === "vm"],
    ["-p", (value) => value === "vm"],
  ]),
  isPositionalAllowed: isWorkspaceRelativeTestPath,
};

const DART_ANALYZE_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set([
    "--fatal-infos",
    "--no-fatal-infos",
    "--fatal-warnings",
    "--no-fatal-warnings",
    "-h",
    "--help",
  ]),
  valueFlags: new Map<string, (value: string) => boolean>([
    ["--format", (value) => DART_ANALYZE_FORMATS.has(value)],
  ]),
  isPositionalAllowed: isWorkspaceRelativePath,
};

const FLUTTER_ANALYZE_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set([
    "--no-pub",
    "--fatal-infos",
    "--no-fatal-infos",
    "--fatal-warnings",
    "--no-fatal-warnings",
    "--preamble",
    "--no-preamble",
    "--current-package",
    "--no-current-package",
    "--congratulate",
    "--no-congratulate",
    "-h",
    "--help",
  ]),
  valueFlags: new Map(),
  isPositionalAllowed: isWorkspaceRelativePath,
};

const DART_FORMAT_ARG_SPEC: AllowedCommandArgSpec = {
  booleanFlags: new Set(["--set-exit-if-changed", "-h", "--help", "--version"]),
  valueFlags: new Map<string, (value: string) => boolean>([
    ["--output", (value) => DART_FORMAT_READ_ONLY_OUTPUTS.has(value)],
    ["-o", (value) => DART_FORMAT_READ_ONLY_OUTPUTS.has(value)],
    ["--show", (value) => DART_FORMAT_SHOW_MODES.has(value)],
    ["--summary", (value) => DART_FORMAT_SUMMARIES.has(value)],
    ["--line-length", (value) => POSITIVE_INT_PATTERN.test(value)],
    ["-l", (value) => POSITIVE_INT_PATTERN.test(value)],
    ["--page-width", (value) => POSITIVE_INT_PATTERN.test(value)],
    ["--indent", (value) => NON_NEGATIVE_INT_PATTERN.test(value)],
    ["-i", (value) => NON_NEGATIVE_INT_PATTERN.test(value)],
    ["--language-version", (value) => DART_LANGUAGE_VERSION_PATTERN.test(value)],
  ]),
  isPositionalAllowed: isWorkspaceRelativePath,
};

const resolveTier1SafeCommand = (
  command: string | undefined,
  platform: NodeJS.Platform,
): { readonly reason: string } | undefined => {
  // Tokenizer enforces POSIX shell quoting/expansion rules; keep Windows shells on Tier-2.
  if (platform === "win32" || !command) return undefined;
  const tokens = tokenizeBareShellCommand(command);
  if (tokens === undefined) return undefined;

  if (tokens[0] === "ffprobe") {
    const parsed = parseAllowedCommandArgs(tokens.slice(1), FFPROBE_ARG_SPEC);
    if (
      parsed === undefined ||
      (parsed.positionalCount === 0 &&
        !parsed.seenFlags.has("-i") &&
        !parsed.seenFlags.has("-version") &&
        !parsed.seenFlags.has("-h") &&
        !parsed.seenFlags.has("-help") &&
        !parsed.seenFlags.has("--help"))
    ) {
      return undefined;
    }
    return { reason: "Read-only local command (ffprobe) auto-approved." };
  }

  const usesFvm = tokens[0] === "fvm";
  const prefix = usesFvm ? "fvm " : "";
  const rest = usesFvm ? tokens.slice(1) : tokens;
  const binary = rest[0];
  const subcommand = rest[1];
  const args = rest.slice(2);

  if (binary === "flutter" && subcommand === "test") {
    if (parseAllowedCommandArgs(args, FLUTTER_TEST_ARG_SPEC) === undefined) return undefined;
    return { reason: `Local test command (${prefix}flutter test) auto-approved.` };
  }
  if (binary === "dart" && subcommand === "test") {
    if (parseAllowedCommandArgs(args, DART_TEST_ARG_SPEC) === undefined) return undefined;
    return { reason: `Local test command (${prefix}dart test) auto-approved.` };
  }
  if (binary === "dart" && subcommand === "analyze") {
    if (parseAllowedCommandArgs(args, DART_ANALYZE_ARG_SPEC) === undefined) return undefined;
    return { reason: `Read-only local command (${prefix}dart analyze) auto-approved.` };
  }
  if (binary === "flutter" && subcommand === "analyze") {
    const parsed = parseAllowedCommandArgs(args, FLUTTER_ANALYZE_ARG_SPEC);
    if (
      parsed === undefined ||
      (!parsed.seenFlags.has("--no-pub") &&
        !parsed.seenFlags.has("-h") &&
        !parsed.seenFlags.has("--help"))
    ) {
      return undefined;
    }
    return { reason: `Read-only local command (${prefix}flutter analyze) auto-approved.` };
  }
  if (binary === "dart" && subcommand === "format") {
    const parsed = parseAllowedCommandArgs(args, DART_FORMAT_ARG_SPEC);
    const isHelpOrVersion =
      parsed?.seenFlags.has("--version") === true ||
      parsed?.seenFlags.has("-h") === true ||
      parsed?.seenFlags.has("--help") === true;
    const hasReadOnlyOutput = parsed?.seenFlags.has("--output") || parsed?.seenFlags.has("-o");
    if (
      parsed === undefined ||
      (!isHelpOrVersion && (parsed.positionalCount === 0 || !hasReadOnlyOutput))
    ) {
      return undefined;
    }
    return { reason: `Read-only local command (${prefix}dart format) auto-approved.` };
  }

  return undefined;
};

const resolveTier1ReadOnlyMcpTool = (
  approval: ApprovalRequestTurnItem,
  matchedTool: DynamicToolTurnItem | undefined,
): string | undefined => {
  if (matchedTool === undefined) return undefined;
  const toolName = matchedTool.toolName?.trim();
  if (!toolName) return undefined;
  const match = MCP_QUALIFIED_TOOL_NAME.exec(toolName);
  const server = match?.groups?.server?.toLowerCase();
  const tool = match?.groups?.tool?.toLowerCase();
  if (
    server === undefined ||
    tool === undefined ||
    !TIER1_READ_ONLY_MCP_TOOLS.has(`${server}.${tool}`)
  ) {
    return undefined;
  }
  const rawPrompt = approval.prompt?.trim();
  if (rawPrompt) {
    const firstLine = (rawPrompt.split("\n", 1)[0] ?? "").trim().toLowerCase();
    const matchesPrompt =
      firstLine === toolName.toLowerCase() ||
      firstLine === `mcp tool ${tool}` ||
      firstLine === `mcp tool ${tool}?` ||
      firstLine === `run mcp_${server}_${tool}` ||
      firstLine === `run mcp_${server}_${tool}?` ||
      firstLine === `mcp__${server}__${tool}`;
    if (!matchesPrompt) return undefined;
  }
  return toolName;
};

const isAutoApproveAllowedForThread = (
  thread: OrchestrationV2AppThread | null,
  managedPolicy: ManagedPolicySummary | undefined,
): boolean => {
  if (thread === null || thread.deletedAt !== null) return false;
  if (thread.runtimeMode !== "auto" || thread.interactionMode === "plan") return false;
  if (thread.linkOrigin !== undefined && thread.linkOrigin.adopted !== true) return false;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  if (maxRuntimeMode !== undefined && isRuntimeModeAbove("auto", maxRuntimeMode)) return false;
  return true;
};

const isAutoApprovableRequest = (item: ApprovalRequestTurnItem): boolean =>
  item.fullAccessOverride === undefined &&
  item.requestKind === "command" &&
  Boolean(item.prompt?.trim()) &&
  (item.options === undefined || item.options.some((option) => option.decision === "accept"));

const isTrustedHumanInstruction = (
  message: OrchestrationV2ConversationMessage | undefined,
): message is OrchestrationV2ConversationMessage =>
  message !== undefined &&
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.linkedSender === undefined &&
  message.senderThreadId === undefined &&
  !message.id.startsWith("async-answer:") &&
  !message.id.startsWith("approval-feedback:") &&
  message.text.trim().length > 0;

const isHardAskApproval = (prompt: string | undefined, appName: string | undefined): boolean => {
  return HARD_ASK_PATTERNS.some(
    (pattern) => pattern.test(prompt ?? "") || pattern.test(appName ?? ""),
  );
};

const errorTagFromCause = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error) && typeof error.value === "object" && error.value !== null) {
    const tag = Reflect.get(error.value, "_tag");
    if (typeof tag === "string" && tag.length > 0) return tag;
  }
  return "defect";
};

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

const clipContextText = (value: string, maxChars: number): string => {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) return normalized;
  return `${graphemePrefix(normalized, maxChars - 1).trimEnd()}…`;
};

const formatContextItem = (item: OrchestrationV2TurnItem): string | undefined => {
  switch (item.type) {
    case "user_message": {
      const text = item.text.trim();
      return text ? `User: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "assistant_message": {
      const text = item.text.trim();
      return text ? `Assistant: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "reasoning": {
      const text = item.text.trim();
      return text ? `Agent reasoning: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "command_execution": {
      const command = item.input.trim();
      const description = item.description?.trim();
      const text = description && command ? `${description}: ${command}` : description || command;
      return text
        ? `Previous command: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}`
        : undefined;
    }
    case "file_change": {
      const label = item.operation ? `${item.operation} ${item.fileName}` : item.fileName;
      return `Previous file change: ${clipContextText(label, MAX_CONTEXT_LINE_CHARS)}`;
    }
    case "dynamic_tool": {
      const name = item.toolName?.trim() || item.title?.trim();
      if (!name) return undefined;
      const preview = formatMcpToolInputPreview(item.input, { maxChars: 240 });
      const text = preview ? `${name} ${preview}` : name;
      return `Previous tool: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}`;
    }
    default:
      return undefined;
  }
};

type DynamicToolTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

const matchesApprovalTool = (
  candidate: OrchestrationV2TurnItem,
  approval: ApprovalRequestTurnItem,
): candidate is DynamicToolTurnItem =>
  candidate.type === "dynamic_tool" &&
  approval.nativeItemRef !== null &&
  candidate.nativeItemRef !== null &&
  candidate.nativeItemRef.driver === approval.nativeItemRef.driver &&
  candidate.nativeItemRef.nativeId === approval.nativeItemRef.nativeId;

const resolveToolPromptEnrichment = (
  approval: ApprovalRequestTurnItem,
  matchedTool: DynamicToolTurnItem | undefined,
): { readonly prompt?: string; readonly appName?: string; readonly truncated: boolean } => {
  if (matchedTool === undefined) {
    return {
      ...(approval.prompt ? { prompt: approval.prompt } : {}),
      ...(approval.appName ? { appName: approval.appName } : {}),
      truncated: false,
    };
  }
  const toolLabel = matchedTool.toolName?.trim() || matchedTool.title?.trim();
  const { preview: inputPreview, truncated } = inspectMcpToolInputPreview(matchedTool.input);
  const rawPrompt = approval.prompt?.trim();
  const derivedAppName =
    matchedTool.toolSource?.name?.trim() ||
    (matchedTool.toolName?.includes(".") ? matchedTool.toolName.split(".")[0]?.trim() : undefined);
  const appName = approval.appName?.trim() || derivedAppName;

  let prompt = rawPrompt;
  if (inputPreview && (!rawPrompt || !rawPrompt.includes(inputPreview))) {
    const label = (toolLabel || rawPrompt || "Tool").trim();
    const detailed = label ? `${label}\n${inputPreview}` : inputPreview;
    prompt =
      rawPrompt &&
      !detailed.startsWith(rawPrompt) &&
      !/^MCP Tool\b/i.test(rawPrompt) &&
      rawPrompt !== toolLabel
        ? `${rawPrompt}\n${detailed}`
        : detailed;
  } else if (!rawPrompt && toolLabel) {
    prompt = toolLabel;
  }

  return {
    ...(prompt ? { prompt } : {}),
    ...(appName ? { appName } : {}),
    truncated,
  };
};

const hasExplainableContent = (item: ApprovalRequestTurnItem) =>
  Boolean(item.prompt?.trim() || item.appName?.trim());

const approvalContentKey = (item: ApprovalRequestTurnItem) =>
  JSON.stringify([
    item.requestKind,
    item.prompt ?? null,
    item.reason ?? null,
    item.appName ?? null,
    item.fullAccessOverride ?? null,
    item.options ?? null,
    item.pushHooks === undefined ? 0 : 1,
  ]);

const isEligibleApproval = (
  item: OrchestrationV2TurnItem | null | undefined,
): item is ApprovalRequestTurnItem =>
  item != null &&
  item.type === "approval_request" &&
  item.status === "waiting" &&
  !item.reason?.trim() &&
  item.pushHooks === undefined;

export class ApprovalReasonReactor extends Context.Service<
  ApprovalReasonReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ApprovalReasonReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcess.Platform;
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_REASONS);

  const attempted = new Map<string, string>();
  const recordAttempt = (key: string, contentKey: string) => {
    if (!attempted.has(key) && attempted.size >= MAX_ATTEMPTED_KEYS) {
      const oldest = attempted.keys().next().value;
      if (oldest !== undefined) attempted.delete(oldest);
    }
    attempted.set(key, contentKey);
  };

  const loadPendingApproval = Effect.fn("ApprovalReasonReactor.loadPendingApproval")(function* (
    threadId: ThreadId,
    itemId: TurnItemId,
    requestId: ApprovalRequestTurnItem["requestId"],
  ) {
    const [current, runtimeRequest] = yield* Effect.all([
      projections.getTurnItem({ threadId, itemId }),
      projections.getRuntimeRequest(threadId, requestId),
    ]);
    if (
      !isEligibleApproval(current) ||
      !hasExplainableContent(current) ||
      (runtimeRequest !== undefined && runtimeRequest.status !== "pending")
    ) {
      return undefined;
    }
    return {
      item: current,
      allowAutoReview:
        runtimeRequest?.responseCapability.type === "live" &&
        runtimeRequest.responseCapability.allowAutoReview === true &&
        runtimeRequest.kind === current.requestKind &&
        runtimeRequest.nodeId === current.nodeId &&
        current.requestId === requestId,
    };
  });

  const providerSupportsAutoMode = Effect.fn("ApprovalReasonReactor.providerSupportsAutoMode")(
    function* (thread: OrchestrationV2AppThread) {
      const instance = yield* providerInstances
        .getInstance(thread.modelSelection.instanceId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (instance === undefined || instance.driverKind !== "antigravity") return false;
      const snapshot = yield* instance.snapshot.getSnapshot.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (snapshot === undefined) return false;
      return providerRuntimeMode("auto", snapshot.supportedRuntimeModes) === "auto";
    },
  );

  const escalateAutoReview = Effect.fn("ApprovalReasonReactor.escalateAutoReview")(
    function* (threadId: ThreadId, requestId: ApprovalRequestTurnItem["requestId"]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const runtimeRequest = yield* projections.getRuntimeRequest(threadId, requestId);
        if (
          runtimeRequest === undefined ||
          runtimeRequest.status !== "pending" ||
          runtimeRequest.responseCapability.type !== "live" ||
          runtimeRequest.responseCapability.allowAutoReview !== true
        ) {
          return;
        }
        const { allowAutoReview: _omit, ...responseCapability } = runtimeRequest.responseCapability;
        const id = yield* idAllocator.allocate.event({ threadId });
        const now = yield* DateTime.now;
        const write = yield* eventSink.writeIfRuntimeRequestUnchanged({
          expected: runtimeRequest,
          events: [
            {
              id,
              type: "runtime-request.updated",
              threadId,
              nodeId: runtimeRequest.nodeId,
              occurredAt: now,
              payload: {
                ...runtimeRequest,
                responseCapability,
              },
            },
          ],
        });
        if (write.committed) return;
      }
    },
    (effect, threadId, requestId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to escalate auto-review runtime request", {
                threadId,
                requestId,
                errorTag: errorTagFromCause(cause),
              }),
        ),
      ),
  );

  const writeApprovalUpdate = Effect.fn("ApprovalReasonReactor.writeApprovalUpdate")(function* (
    threadId: ThreadId,
    expected: ApprovalRequestTurnItem,
    patch: { readonly reason?: string; readonly reasonGenerating?: true },
  ) {
    const id = yield* idAllocator.allocate.event({ threadId });
    const now = yield* DateTime.now;
    const { reasonGenerating: _omit, ...base } = expected;
    return yield* eventSink.writeIfTurnItemUnchanged({
      expected,
      events: [
        {
          id,
          type: "turn-item.updated",
          threadId,
          ...(expected.runId === null ? {} : { runId: expected.runId }),
          ...(expected.nodeId === null ? {} : { nodeId: expected.nodeId }),
          occurredAt: now,
          payload: { ...base, ...patch, updatedAt: now },
        },
      ],
    });
  });

  const collectApprovalContext = Effect.fn("ApprovalReasonReactor.collectApprovalContext")(
    function* (
      threadId: ThreadId,
      item: ApprovalRequestTurnItem,
      needsAutoContext: boolean,
    ): Effect.fn.Return<{
      readonly recentContext?: string;
      readonly userMessages?: string;
      readonly matchedTool?: DynamicToolTurnItem;
      readonly runAllowsAuto: boolean;
    }> {
      const [runMessageResult, tail, runModesAllowed] = yield* Effect.all([
        item.runId === null
          ? Effect.succeed({ ok: true as const, message: undefined })
          : projections.getRunMessage(threadId, item.runId).pipe(
              Effect.map((message) => ({ ok: true as const, message })),
              Effect.orElseSucceed(() => ({ ok: false as const, message: undefined })),
            ),
        item.runId === null
          ? Effect.succeed([] as ReadonlyArray<OrchestrationV2TurnItem>)
          : projections
              .getTurnItemTail(threadId, {
                runIds: [item.runId],
                types: [
                  "user_message",
                  "assistant_message",
                  "reasoning",
                  "command_execution",
                  "file_change",
                  "dynamic_tool",
                ],
                limit: 10,
                before: { ordinal: item.ordinal, id: item.id },
              })
              .pipe(Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2TurnItem> => [])),
        !needsAutoContext || item.runId === null
          ? Effect.succeed(true)
          : projections.getThreadRecords(threadId, ["runs", "attempts"]).pipe(
              Effect.map((records) => {
                const run = records.runs.find((candidate) => candidate.id === item.runId);
                const attemptModes = records.attempts.find(
                  (attempt) => attempt.id === run?.activeAttemptId,
                )?.startedModes;
                return (
                  attemptModes === undefined ||
                  (attemptModes.runtimeMode === "auto" && attemptModes.interactionMode !== "plan")
                );
              }),
              Effect.orElseSucceed(() => false),
            ),
      ]);

      const lines: Array<string> = [];
      let hasUserMessage = false;
      let matchedTool: DynamicToolTurnItem | undefined;
      for (const candidate of [...tail].reverse()) {
        if (matchesApprovalTool(candidate, item)) {
          matchedTool = candidate;
          continue;
        }
        const line = formatContextItem(candidate);
        if (line === undefined) continue;
        if (candidate.type === "user_message") hasUserMessage = true;
        lines.push(line);
      }

      const runMessage = runMessageResult.message;
      const fallbackMessage = runMessage?.text.trim();
      if (!hasUserMessage && fallbackMessage) {
        lines.unshift(`User request: ${clipContextText(fallbackMessage, MAX_CONTEXT_LINE_CHARS)}`);
      }

      const selected: Array<string> = [];
      let totalLength = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!;
        const addedLength = selected.length === 0 ? line.length : line.length + 1;
        if (totalLength + addedLength > MAX_RECENT_CONTEXT_CHARS) break;
        selected.unshift(line);
        totalLength += addedLength;
      }

      const userMessages =
        needsAutoContext && isTrustedHumanInstruction(runMessage)
          ? `- ${clipContextText(runMessage.text, MAX_CONTEXT_LINE_CHARS)}`
          : undefined;
      const runAllowsAuto =
        runModesAllowed && runMessageResult.ok && runMessage?.scheduledTaskId === undefined;

      return {
        ...(selected.length > 0 ? { recentContext: selected.join("\n") } : {}),
        ...(userMessages ? { userMessages } : {}),
        ...(matchedTool ? { matchedTool } : {}),
        runAllowsAuto,
      };
    },
  );

  const dispatchAutoApprove = Effect.fn("ApprovalReasonReactor.dispatchAutoApprove")(function* (
    threadId: ThreadId,
    item: ApprovalRequestTurnItem,
  ) {
    // Uninterruptible so the runtime-request.updated event emitted by our own dispatch
    // cannot interrupt commitCommand/logging via FiberMap.remove in start().
    return yield* Effect.uninterruptible(
      engine
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`server:auto-approve:${threadId}:${item.requestId}`),
          threadId,
          requestId: item.requestId,
          decision: "accept",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.tap(() =>
            Effect.logInfo("Auto-approved runtime request", {
              threadId,
              requestId: item.requestId,
              requestKind: item.requestKind,
            }),
          ),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logDebug("Skipped auto-approve dispatch", {
                  threadId,
                  requestId: item.requestId,
                  errorTag: errorTagFromCause(cause),
                }).pipe(Effect.as(false)),
          ),
        ),
    );
  });

  const generateReason = Effect.fn("ApprovalReasonReactor.generateReason")(
    function* (threadId: ThreadId, item: ApprovalRequestTurnItem) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null) return;

      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) {
        yield* escalateAutoReview(threadId, item.requestId);
        return;
      }

      const key = `${threadId}:${item.requestId}`;
      const worktreePath = thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const cwd = worktreeExists ? worktreePath : project.value.workspaceRoot;
      const threadTitle = thread.title.trim();

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const pending = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (pending === undefined) {
          yield* escalateAutoReview(threadId, item.requestId);
          return;
        }
        const { item: initial, allowAutoReview } = pending;
        const contentKey = approvalContentKey(initial);
        recordAttempt(key, contentKey);

        const latestThread = yield* projections.findThread(threadId);
        const canAutoApprove =
          allowAutoReview &&
          isAutoApproveAllowedForThread(latestThread, serverSettings.managedPolicy) &&
          isAutoApprovableRequest(initial) &&
          latestThread !== null &&
          (yield* providerSupportsAutoMode(latestThread));

        const { recentContext, userMessages, matchedTool, runAllowsAuto } =
          yield* collectApprovalContext(threadId, initial, canAutoApprove);
        const enriched = resolveToolPromptEnrichment(initial, matchedTool);
        const classifyAuto =
          canAutoApprove &&
          runAllowsAuto &&
          !enriched.truncated &&
          (enriched.prompt?.length ?? 0) <= MAX_APPROVAL_PROMPT_CHARS &&
          !isHardAskApproval(enriched.prompt, enriched.appName);
        const tier1ToolName = classifyAuto
          ? resolveTier1ReadOnlyMcpTool(initial, matchedTool)
          : undefined;
        const tier1Decision =
          tier1ToolName !== undefined
            ? { reason: `Read-only MCP tool (${tier1ToolName}) auto-approved.` }
            : classifyAuto && matchedTool === undefined && !enriched.appName
              ? resolveTier1SafeCommand(enriched.prompt, hostPlatform)
              : undefined;
        if (tier1Decision !== undefined) {
          const write = yield* writeApprovalUpdate(threadId, initial, {
            reason: tier1Decision.reason,
          });
          if (!write.committed) continue;
          const approved = yield* dispatchAutoApprove(threadId, initial);
          if (!approved) {
            yield* escalateAutoReview(threadId, initial.requestId);
          }
          return;
        }
        if (initial.reasonGenerating !== true) {
          const startWrite = yield* writeApprovalUpdate(threadId, initial, {
            reasonGenerating: true,
          });
          if (!startWrite.committed) continue;
        }
        if (!classifyAuto && allowAutoReview) {
          yield* escalateAutoReview(threadId, initial.requestId);
        }

        const settings = resolveProjectSettings(
          yield* serverSettings.getSettings,
          thread.projectId,
        ).settings;
        const result = yield* semaphore.withPermits(1)(
          textGeneration.generateApprovalReason({
            cwd,
            requestKind: initial.requestKind,
            ...(enriched.prompt ? { prompt: enriched.prompt } : {}),
            ...(enriched.appName ? { appName: enriched.appName } : {}),
            projectTitle: project.value.title,
            ...(threadTitle ? { threadTitle } : {}),
            ...(recentContext ? { recentContext } : {}),
            ...(classifyAuto ? { classifyAuto: true } : {}),
            ...(classifyAuto && userMessages ? { userMessages } : {}),
            modelSelection: settings.textGenerationModelSelection,
            projectId: thread.projectId,
            responseTimeout: classifyAuto ? "15 seconds" : "30 seconds",
          }),
        );

        const currentPending = yield* loadPendingApproval(threadId, item.id, item.requestId);
        if (currentPending === undefined) {
          yield* escalateAutoReview(threadId, item.requestId);
          return;
        }
        const { item: current, allowAutoReview: stillAllowed } = currentPending;
        if (approvalContentKey(current) !== contentKey) continue;

        const write = yield* writeApprovalUpdate(threadId, current, { reason: result.reason });
        if (write.committed) {
          if (classifyAuto && stillAllowed && result.decision === "allow") {
            const approved = yield* dispatchAutoApprove(threadId, current);
            if (!approved) {
              yield* escalateAutoReview(threadId, current.requestId);
            }
          } else {
            if (stillAllowed) {
              yield* escalateAutoReview(threadId, current.requestId);
            }
            if (classifyAuto) {
              yield* Effect.logDebug("Classifier escalated runtime request to user", {
                threadId,
                requestId: current.requestId,
                requestKind: current.requestKind,
              });
            }
          }
          return;
        }
      }
      yield* escalateAutoReview(threadId, item.requestId);
    },
    (effect, threadId, item) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Approval reason generation failed", {
                threadId,
                requestId: item.requestId,
                errorTag: errorTagFromCause(cause),
              }).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const current = yield* projections
                      .getTurnItem({ threadId, itemId: item.id })
                      .pipe(Effect.orElseSucceed(() => undefined));
                    if (isEligibleApproval(current) && current.reasonGenerating === true) {
                      yield* writeApprovalUpdate(threadId, current, {}).pipe(Effect.ignoreCause);
                    }
                    yield* escalateAutoReview(threadId, item.requestId);
                  }),
                ),
              ),
        ),
      ),
  );

  const start: ApprovalReasonReactor["Service"]["start"] = Effect.fn("ApprovalReasonReactor.start")(
    function* () {
      const runs = yield* FiberMap.make<string>();
      const scheduleApproval = Effect.fn("ApprovalReasonReactor.scheduleApproval")(function* (
        threadId: ThreadId,
        item: ApprovalRequestTurnItem,
      ) {
        const key = `${threadId}:${item.requestId}`;
        const contentKey = approvalContentKey(item);
        if (attempted.get(key) === contentKey) return;
        recordAttempt(key, contentKey);
        yield* FiberMap.run(runs, key, generateReason(threadId, item));
      });

      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
              const item = event.payload;
              const key = `${event.threadId}:${item.requestId}`;
              // Only cancel in-flight work when the approval leaves waiting; writing our own
              // reason emits a waiting turn-item.updated right before dispatchAutoApprove runs.
              if (item.status !== "waiting") {
                yield* FiberMap.remove(runs, key);
                return;
              }
              if (!isEligibleApproval(item) || !hasExplainableContent(item)) {
                if (!(yield* FiberMap.has(runs, key))) {
                  yield* escalateAutoReview(event.threadId, item.requestId);
                }
                return;
              }
              yield* scheduleApproval(event.threadId, item);
              return;
            }
            if (event.type === "runtime-request.updated") {
              const key = `${event.threadId}:${event.payload.id}`;
              if (event.payload.status !== "pending") {
                yield* FiberMap.remove(runs, key);
                return;
              }
              const pendingAutoReview = isRuntimeRequestPendingAutoReview(event.payload);
              // Some adapters publish the turn item before the runtime request; re-run once pending.
              const context = yield* projections
                .getRuntimeResponseContext(event.threadId, event.payload.id)
                .pipe(Effect.orElseSucceed(() => undefined));
              const item = context?.item;
              if (item === undefined) return;
              if (isEligibleApproval(item) && hasExplainableContent(item)) {
                if (pendingAutoReview || !attempted.has(key)) {
                  attempted.delete(key);
                  yield* scheduleApproval(event.threadId, item);
                }
              } else if (pendingAutoReview && !(yield* FiberMap.has(runs, key))) {
                yield* escalateAutoReview(event.threadId, event.payload.id);
              }
              return;
            }
            if (event.type === "thread.deleted") {
              const prefix = `${event.threadId}:`;
              for (const [key] of runs) {
                if (key.startsWith(prefix)) yield* FiberMap.remove(runs, key);
              }
            }
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Approval reason event stream failed", {
              errorTag: errorTagFromCause(cause),
            }),
          ),
        ),
      );
    },
  );

  return ApprovalReasonReactor.of({ start });
});

export const layer = Layer.effect(ApprovalReasonReactor, make);
