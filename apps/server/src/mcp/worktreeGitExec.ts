const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "blame",
  "branch",
  "cat-file",
  "check-ignore",
  "checkout",
  "cherry-pick",
  "commit",
  "config",
  "describe",
  "diff",
  "fetch",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge",
  "merge-base",
  "mv",
  "name-rev",
  "notes",
  "pull",
  "push",
  "rebase",
  "reflog",
  "reset",
  "restore",
  "rev-list",
  "rev-parse",
  "revert",
  "rm",
  "shortlog",
  "show",
  "show-ref",
  "stash",
  "status",
  "switch",
  "symbolic-ref",
  "tag",
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "branch",
  "checkout",
  "cherry-pick",
  "commit",
  "config",
  "fetch",
  "merge",
  "mv",
  "pull",
  "push",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "switch",
  "tag",
]);

const DEFAULT_PROTECTED_BRANCHES = new Set(["main", "master"]);

const PUSH_VALUE_FLAGS = new Set(["--repo", "-o", "--push-option"]);
const TAG_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-u",
  "--local-user",
  "--cleanup",
  "--sort",
  "--format",
  "--points-at",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
]);
const TAG_SHORT_VALUE_CHARS = new Set(["m", "F", "u"]);
const REMOTE_FETCH_VALUE_FLAGS = new Set([
  "--depth",
  "--deepen",
  "--shallow-since",
  "--shallow-exclude",
  "--negotiation-tip",
  "--refmap",
  "-j",
  "--jobs",
  "-o",
  "--server-option",
  "-s",
  "--strategy",
  "-X",
  "--strategy-option",
  "--cleanup",
  "--filter",
]);

const COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "-F",
  "--file",
  "-t",
  "--template",
  "--fixup",
  "--squash",
  "--author",
  "--date",
  "--cleanup",
  "--trailer",
  "--pathspec-from-file",
]);
const COMMIT_SHORT_VALUE_CHARS = new Set(["m", "C", "c", "F", "t"]);

const GLOBALLY_BLOCKED_LONG_OPTIONS = [
  "upload-pack",
  "receive-pack",
  "exec",
  "config-env",
  "ext-diff",
  "no-index",
  "output",
  "textconv",
] as const;

const STACK_HELP_ONLY_ARGS = new Set(["--help", "-h", "--version", "version", "help"]);

const ALLOWED_STACK_SUBCOMMANDS = new Set([
  "init",
  "add",
  "up",
  "down",
  "top",
  "bottom",
  "trunk",
  "checkout",
  "view",
  "rebase",
  "push",
  "submit",
  "sync",
  "unstack",
  "link",
  "status",
  "list",
  "help",
  "version",
  "--help",
  "-h",
  "--version",
]);

const MUTATING_STACK_SUBCOMMANDS = new Set([
  "init",
  "add",
  "up",
  "down",
  "top",
  "bottom",
  "trunk",
  "checkout",
  "rebase",
  "push",
  "submit",
  "sync",
  "unstack",
  "link",
]);

export interface AllowedForkPushTarget {
  readonly remoteKey: string;
  readonly headBranch: string;
}

export interface GitExecValidationContext {
  readonly currentBranch: string | null;
  readonly upstreamBranch: string | null;
  readonly configuredRemotes: ReadonlySet<string>;
  readonly protectedBranches: ReadonlySet<string>;
  readonly localTags?: ReadonlySet<string>;
  readonly allowedForkPushTargets?: ReadonlyArray<AllowedForkPushTarget>;
}

const SAFE_EDITOR_CONFIGS = new Set(["core.editor=true", "core.editor=:"]);
const SCP_SSH_REMOTE_PATTERN = /^git@([a-z0-9.-]+):([a-z0-9_.-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i;
const MERGE_DRIVER_KEY_PATTERN = /^merge\.([a-z0-9][a-z0-9._-]*)\.driver$/i;
const MERGE_DRIVER_FORBIDDEN_CHARS = /[;|&`$><(){}*?[\]!#~\r\n\0'\\]/;
const SAFE_MERGE_DRIVER_INTERPRETERS = new Set(["node", "sh", "bash", "python3"]);
// Only Git-generated temp filenames (%O/%A/%B) and marker size (%L) are safe in `sh -c`;
// %P/%S/%X/%Y expand attacker-controlled paths/labels and enable shell injection.
const SAFE_MERGE_DRIVER_PLACEHOLDERS = new Set(["%O", "%A", "%B", "%L"]);

export type SafeMergeDriverConfig =
  | { readonly kind: "ours"; readonly driverName: "ours" }
  | { readonly kind: "script"; readonly driverName: string; readonly scriptPath: string };

interface MergeDriverToken {
  readonly value: string;
  readonly quoted: boolean;
}

function tokenizeMergeDriverValue(value: string): ReadonlyArray<MergeDriverToken> | null {
  if (value.trim() === "" || MERGE_DRIVER_FORBIDDEN_CHARS.test(value)) return null;
  const tokens: Array<MergeDriverToken> = [];
  let index = 0;
  while (index < value.length) {
    while (index < value.length && (value[index] === " " || value[index] === "\t")) index++;
    if (index >= value.length) break;
    if (value[index] === '"') {
      index++;
      const start = index;
      while (index < value.length && value[index] !== '"') index++;
      if (index >= value.length) return null;
      const token = value.slice(start, index);
      if (token.length === 0) return null;
      index++;
      if (index < value.length && value[index] !== " " && value[index] !== "\t") return null;
      tokens.push({ value: token, quoted: true });
    } else {
      const start = index;
      while (index < value.length && value[index] !== " " && value[index] !== "\t") {
        if (value[index] === '"') return null;
        index++;
      }
      tokens.push({ value: value.slice(start, index), quoted: false });
    }
  }
  return tokens;
}

/**
 * Parses a safe repo-local `git config [--local] merge.<name>.driver <value>` invocation:
 * either `merge.ours.driver true`, or a merge driver invoking a repo script with only unquoted Git
 * merge-driver placeholders (`%O`, `%A`, `%B`, `%L`) and no shell metacharacters or flags.
 */
export function parseSafeMergeDriverConfig(
  args: ReadonlyArray<string>,
): SafeMergeDriverConfig | null {
  const { subcommand, subcommandIndex } = extractGitSubcommand(args);
  if (subcommand !== "config") return null;
  const { options, positionals } = splitOptionsAndPositionals(args.slice(subcommandIndex + 1));
  if (options.some((flag) => flag !== "--local") || positionals.length !== 2) return null;
  const [key, value] = positionals;
  if (key === undefined || value === undefined) return null;
  const match = MERGE_DRIVER_KEY_PATTERN.exec(key);
  if (match === null) return null;
  const driverName = match[1]!;
  if (key === "merge.ours.driver" && value === "true") {
    return { kind: "ours", driverName: "ours" };
  }
  const tokens = tokenizeMergeDriverValue(value);
  if (tokens === null || tokens.length < 2) return null;
  let scriptIndex = 0;
  if (!tokens[0]!.quoted && SAFE_MERGE_DRIVER_INTERPRETERS.has(tokens[0]!.value)) {
    scriptIndex = 1;
  } else if (!tokens[0]!.value.includes("/")) {
    return null;
  }
  const scriptToken = tokens[scriptIndex];
  const placeholders = tokens.slice(scriptIndex + 1);
  if (
    scriptToken === undefined ||
    scriptToken.value.length === 0 ||
    scriptToken.value.startsWith("-") ||
    scriptToken.value.includes("%") ||
    (scriptIndex === 0 && !scriptToken.quoted && scriptToken.value.includes("=")) ||
    placeholders.length === 0 ||
    !placeholders.every(
      (placeholder) => !placeholder.quoted && SAFE_MERGE_DRIVER_PLACEHOLDERS.has(placeholder.value),
    )
  ) {
    return null;
  }
  return { kind: "script", driverName, scriptPath: scriptToken.value };
}

/**
 * Parses an HTTPS or SSH Git remote URL into a normalized lowercase `host/owner/repo` key.
 * Rejects local paths, credentials in URLs, non-HTTPS/SSH schemes, and traversal segments.
 */
export function parseRemoteRepositoryKey(remote: string): string | null {
  const trimmed = remote.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  const scp = SCP_SSH_REMOTE_PATTERN.exec(trimmed);
  if (scp !== null) {
    const [, host, owner, repo] = scp;
    if (
      !host ||
      !owner ||
      !repo ||
      owner === "." ||
      owner === ".." ||
      repo === "." ||
      repo === ".."
    )
      return null;
    return `${host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}`;
  }
  const url = URL.parse(trimmed);
  if (url === null) return null;
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return null;
  if (url.password !== "" || url.search !== "" || url.hash !== "") return null;
  if (url.protocol === "https:" && url.username !== "") return null;
  if (url.protocol === "ssh:" && url.username !== "" && url.username !== "git") return null;
  const segments = url.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) return null;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  if (
    owner === "" ||
    repo === "" ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !/^[a-z0-9_.-]+$/i.test(owner) ||
    !/^[a-z0-9_.-]+$/i.test(repo)
  ) {
    return null;
  }
  return `${url.host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

export function extractGitPushTarget(args: ReadonlyArray<string>): {
  readonly remote: string | undefined;
  readonly refspecs: ReadonlyArray<string>;
} | null {
  const { subcommand, subcommandIndex } = extractGitSubcommand(args);
  if (subcommand !== "push") return null;
  const { positionals } = splitOptionsAndPositionals(
    args.slice(subcommandIndex + 1),
    PUSH_VALUE_FLAGS,
  );
  return { remote: positionals[0], refspecs: positionals.slice(1) };
}

export function resolvePushRefspecDestination(
  refspec: string,
  currentBranch: string | null,
): string | null {
  const cleaned = refspec.replace(/^\+/, "").trim();
  if (cleaned === "") return null;
  const colon = cleaned.indexOf(":");
  const rawDest = colon >= 0 ? cleaned.slice(colon + 1).trim() : cleaned;
  if (rawDest === "") return null;
  const target = normalizeBranchTarget(rawDest);
  if (target === "HEAD" || target === "@") return currentBranch;
  return target;
}

function splitOptionsAndPositionals(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string> = new Set(),
): {
  readonly options: ReadonlyArray<string>;
  readonly positionals: ReadonlyArray<string>;
} {
  const options: Array<string> = [];
  const positionals: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith("-")) {
      options.push(arg);
      if (!arg.includes("=") && valueFlags.has(arg)) {
        const value = args[index + 1];
        if (value !== undefined) {
          options.push(value);
          index++;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { options, positionals };
}

function matchesLongOptionPrefix(
  arg: string,
  canonicalWithoutDashes: string,
  minPrefixLength = 2,
): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=")[0] ?? "";
  return name.length >= minPrefixLength && canonicalWithoutDashes.startsWith(name);
}

function hasShortFlag(arg: string, flagChar: string): boolean {
  return (
    arg.startsWith("-") &&
    !arg.startsWith("--") &&
    arg.length > 1 &&
    arg.slice(1).includes(flagChar)
  );
}

function normalizeBranchTarget(ref: string): string {
  const cleaned = ref.replace(/^\+/, "").trim();
  return cleaned.startsWith("refs/heads/") ? cleaned.slice("refs/heads/".length) : cleaned;
}

function isTagRef(ref: string): boolean {
  const cleaned = ref.replace(/^\+/, "").trim();
  return cleaned.startsWith("refs/tags/");
}

function isTagPushRefspec(refspec: string, localTags?: ReadonlySet<string>): boolean {
  const cleaned = refspec.replace(/^\+/, "").trim();
  const colon = cleaned.indexOf(":");
  const target = colon >= 0 ? cleaned.slice(colon + 1).trim() : cleaned;
  return isTagRef(target) || (localTags !== undefined && localTags.has(target));
}

function validateTagArgs(rest: ReadonlyArray<string>): string | undefined {
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    if (matchesLongOptionPrefix(arg, "force")) {
      return "`git tag -f` / `--force` is blocked via `t3_git_exec` because it overwrites existing tags.";
    }
    if (matchesLongOptionPrefix(arg, "delete")) {
      return "`git tag -d` / `--delete` is blocked via `t3_git_exec`. Confirm with the user first.";
    }
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && TAG_VALUE_FLAGS.has(arg)) {
        index++;
      }
      continue;
    }
    for (let charIndex = 1; charIndex < arg.length; charIndex++) {
      const char = arg[charIndex]!;
      if (TAG_SHORT_VALUE_CHARS.has(char)) {
        if (charIndex === arg.length - 1) {
          index++;
        }
        break;
      }
      if (char === "f") {
        return "`git tag -f` / `--force` is blocked via `t3_git_exec` because it overwrites existing tags.";
      }
      if (char === "d") {
        return "`git tag -d` / `--delete` is blocked via `t3_git_exec`. Confirm with the user first.";
      }
    }
  }
  return undefined;
}

function isProtectedPushRefspec(
  refspec: string,
  currentBranch: string | null,
  upstreamBranch: string | null,
  protectedBranches: ReadonlySet<string>,
): boolean {
  const cleaned = refspec.replace(/^\+/, "").trim();
  if (cleaned === "") return false;
  const colon = cleaned.indexOf(":");
  if (colon >= 0) {
    const dest = normalizeBranchTarget(cleaned.slice(colon + 1));
    const src = normalizeBranchTarget(cleaned.slice(0, colon));
    if (protectedBranches.has(dest)) return true;
    if (dest === "" && protectedBranches.has(src)) return true;
    return false;
  }
  const target = normalizeBranchTarget(cleaned);
  if (protectedBranches.has(target)) return true;
  if (
    (target === "HEAD" || target === "@") &&
    ((currentBranch !== null && protectedBranches.has(currentBranch)) ||
      (upstreamBranch !== null && protectedBranches.has(upstreamBranch)))
  ) {
    return true;
  }
  return false;
}

export function extractGitFileFlagPaths(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const { subcommand, subcommandIndex } = extractGitSubcommand(args);
  if (subcommand !== "commit" && subcommand !== "tag") return [];
  const rest = args.slice(subcommandIndex + 1);
  const valueFlags = subcommand === "commit" ? COMMIT_VALUE_FLAGS : TAG_VALUE_FLAGS;
  const shortValueChars =
    subcommand === "commit" ? COMMIT_SHORT_VALUE_CHARS : TAG_SHORT_VALUE_CHARS;
  const paths: Array<string> = [];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (matchesLongOptionPrefix(arg, "file")) {
        const value = eq >= 0 ? arg.slice(eq + 1) : rest[index + 1];
        if (eq < 0 && value !== undefined) index++;
        if (value !== undefined && value !== "" && value !== "-") {
          paths.push(value);
        }
        continue;
      }
      if (eq < 0 && valueFlags.has(arg)) {
        index++;
      }
      continue;
    }
    for (let charIndex = 1; charIndex < arg.length; charIndex++) {
      const char = arg[charIndex]!;
      if (char === "F") {
        const value = charIndex === arg.length - 1 ? rest[index + 1] : arg.slice(charIndex + 1);
        if (charIndex === arg.length - 1 && value !== undefined) index++;
        if (value !== undefined && value !== "" && value !== "-") {
          paths.push(value);
        }
        break;
      }
      if (shortValueChars.has(char)) {
        if (charIndex === arg.length - 1) {
          index++;
        }
        break;
      }
    }
  }
  return paths;
}

export function extractGitSubcommand(args: ReadonlyArray<string>): {
  readonly subcommand: string | undefined;
  readonly subcommandIndex: number;
  readonly globalArgs: ReadonlyArray<string>;
  readonly normalizedArgs: ReadonlyArray<string>;
} {
  const globalArgs: Array<string> = [];
  const normalizedPrefix: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--no-pager") {
      globalArgs.push(arg);
      normalizedPrefix.push(arg);
      continue;
    }
    if (arg === "-c" && index + 1 < args.length && SAFE_EDITOR_CONFIGS.has(args[index + 1]!)) {
      index++;
      continue;
    }
    if (arg.startsWith("-c") && SAFE_EDITOR_CONFIGS.has(arg.slice(2))) {
      continue;
    }
    if (!arg.startsWith("-")) {
      return {
        subcommand: arg,
        subcommandIndex: index,
        globalArgs,
        normalizedArgs: [...normalizedPrefix, ...args.slice(index)],
      };
    }
    globalArgs.push(arg);
    normalizedPrefix.push(arg);
  }
  return {
    subcommand: undefined,
    subcommandIndex: -1,
    globalArgs,
    normalizedArgs: normalizedPrefix,
  };
}

export function isMutatingGitSubcommand(subcommand: string | undefined): boolean {
  return subcommand !== undefined && MUTATING_GIT_SUBCOMMANDS.has(subcommand);
}

export function validateGitExecArgs(
  args: ReadonlyArray<string>,
  context: GitExecValidationContext,
): string | undefined {
  if (args.length === 0) {
    return 'Pass at least one git argument, e.g. `["status", "-sb"]`.';
  }
  const { subcommand, subcommandIndex, globalArgs, normalizedArgs } = extractGitSubcommand(args);
  if (
    normalizedArgs.length === 1 &&
    (normalizedArgs[0] === "--version" || normalizedArgs[0] === "--help")
  ) {
    return undefined;
  }
  for (const flag of globalArgs) {
    if (flag !== "--no-pager") {
      return `Global git flag \`${flag}\` is not allowed via \`t3_git_exec\`. Pass \`cwd\` instead of \`-C\`, and omit config-override flags.`;
    }
  }
  if (subcommand === undefined || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return `Git subcommand \`${subcommand ?? ""}\` is not allowed via \`t3_git_exec\`.`;
  }
  const rest = args.slice(subcommandIndex + 1);
  const { options, positionals } = splitOptionsAndPositionals(rest);
  for (const arg of options) {
    if (
      GLOBALLY_BLOCKED_LONG_OPTIONS.some((blocked) =>
        // `--text` is a valid option on diff/grep/show/log; `--textconv` starts abbreviating at `--textc`.
        matchesLongOptionPrefix(arg, blocked, blocked === "textconv" ? 5 : 2),
      )
    ) {
      return `Flag \`${arg}\` is not allowed via \`t3_git_exec\`.`;
    }
  }
  if (
    subcommand === "rebase" &&
    options.some((arg) => hasShortFlag(arg, "x") || matchesLongOptionPrefix(arg, "exec"))
  ) {
    return "Arbitrary `--exec` / `-x` commands on `git rebase` are not allowed via `t3_git_exec`.";
  }
  const isStashShow = subcommand === "stash" && rest[0] === "show";
  if (
    ["add", "checkout", "rebase", "reset", "restore", "stash"].includes(subcommand) &&
    options.some(
      (arg) =>
        hasShortFlag(arg, "i") ||
        matchesLongOptionPrefix(arg, "interactive") ||
        (!isStashShow && (hasShortFlag(arg, "p") || matchesLongOptionPrefix(arg, "patch"))),
    )
  ) {
    return `Interactive flags (\`-i\` / \`-p\`) are not supported in \`t3_git_exec\`.`;
  }
  if (
    subcommand === "reset" &&
    options.some(
      (arg) => matchesLongOptionPrefix(arg, "hard") || matchesLongOptionPrefix(arg, "merge"),
    )
  ) {
    return "`git reset --hard` and `--merge` are blocked via `t3_git_exec` because they discard uncommitted changes.";
  }
  if (
    (subcommand === "checkout" || subcommand === "switch") &&
    options.some((arg) => hasShortFlag(arg, "f") || matchesLongOptionPrefix(arg, "force"))
  ) {
    return `\`git ${subcommand} --force\` is blocked via \`t3_git_exec\` because it discards uncommitted changes.`;
  }
  if (
    subcommand === "branch" &&
    options.some(
      (arg) =>
        hasShortFlag(arg, "D") ||
        hasShortFlag(arg, "f") ||
        hasShortFlag(arg, "M") ||
        hasShortFlag(arg, "C") ||
        matchesLongOptionPrefix(arg, "force"),
    )
  ) {
    return "`git branch -D` / `-M` / `-C` / `--force` is blocked via `t3_git_exec`; use `-d` / `-m` / `-c` or confirm with the user.";
  }
  if (subcommand === "tag") {
    const tagError = validateTagArgs(rest);
    if (tagError !== undefined) return tagError;
  }
  if (subcommand === "stash") {
    if (positionals[0] === "drop" || positionals[0] === "clear") {
      return `\`git stash ${positionals[0]}\` is blocked via \`t3_git_exec\` because it irreversibly discards stashed work.`;
    }
  }
  if (subcommand === "reflog") {
    if (positionals[0] === "expire" || positionals[0] === "delete") {
      return `\`git reflog ${positionals[0]}\` is blocked via \`t3_git_exec\`.`;
    }
  }
  if (subcommand === "config") {
    if (options.some((flag) => flag !== "--local")) {
      return "Only local `git config` writes for `rerere.enabled`, `remote.pushDefault`, or safe repo-local `merge.<name>.driver` are allowed via `t3_git_exec`.";
    }
    const [key, value] = positionals;
    const validRerere = key === "rerere.enabled" && (value === "true" || value === "false");
    const validPushDefault =
      key === "remote.pushDefault" && value !== undefined && context.configuredRemotes.has(value);
    const validMergeDriver = parseSafeMergeDriverConfig(args) !== null;
    if (positionals.length !== 2 || (!validRerere && !validPushDefault && !validMergeDriver)) {
      return "Only `git config [--local] rerere.enabled <true|false>`, `remote.pushDefault <configured-remote>`, `merge.ours.driver true`, or repo-local `merge.<name>.driver` pointing to a tracked repo script with unquoted Git merge placeholders (`%O`, `%A`, `%B`, `%L`) is allowed via `t3_git_exec`.";
    }
  }
  if (subcommand === "fetch" || subcommand === "pull" || subcommand === "ls-remote") {
    const { options: remoteOptions, positionals } = splitOptionsAndPositionals(
      rest,
      REMOTE_FETCH_VALUE_FLAGS,
    );
    const hasAll = remoteOptions.some((arg) => arg === "--all");
    const hasMultiple = remoteOptions.some((arg) => matchesLongOptionPrefix(arg, "multiple"));
    const remotesToCheck = hasAll ? [] : hasMultiple ? positionals : positionals.slice(0, 1);
    for (const remote of remotesToCheck) {
      if (!context.configuredRemotes.has(remote)) {
        return `Remote \`${remote}\` is not a configured git remote in this repository. Arbitrary URLs/paths are blocked via \`t3_git_exec\`.`;
      }
    }
  }
  if (subcommand === "push") {
    const { options: pushOptions, positionals } = splitOptionsAndPositionals(
      rest,
      PUSH_VALUE_FLAGS,
    );
    let hasForceWithLease = false;
    for (const arg of pushOptions) {
      if (
        matchesLongOptionPrefix(arg, "all") ||
        matchesLongOptionPrefix(arg, "mirror") ||
        matchesLongOptionPrefix(arg, "tags") ||
        matchesLongOptionPrefix(arg, "repo")
      ) {
        return `\`git push ${arg}\` is blocked via \`t3_git_exec\`.`;
      }
      if (matchesLongOptionPrefix(arg, "delete") || hasShortFlag(arg, "d")) {
        return "Deleting remote refs via `t3_git_exec` is blocked. Confirm with the user first.";
      }
      if (matchesLongOptionPrefix(arg, "force") || hasShortFlag(arg, "f")) {
        return "`git push --force` is blocked via `t3_git_exec`; use `--force-with-lease` on a feature branch instead.";
      }
      if (
        matchesLongOptionPrefix(arg, "force-with-lease") ||
        matchesLongOptionPrefix(arg, "force-if-includes")
      ) {
        hasForceWithLease = true;
      }
    }
    const remote = positionals[0];
    let matchingForkTargets: ReadonlyArray<AllowedForkPushTarget> | undefined;
    if (remote !== undefined && !context.configuredRemotes.has(remote)) {
      const remoteKey = parseRemoteRepositoryKey(remote);
      matchingForkTargets =
        remoteKey === null
          ? undefined
          : context.allowedForkPushTargets?.filter((target) => target.remoteKey === remoteKey);
      if (matchingForkTargets === undefined || matchingForkTargets.length === 0) {
        return `Remote \`${remote}\` is not a configured git remote or an open PR's contributor fork with maintainer edits enabled. Arbitrary URLs are blocked via \`t3_git_exec\`.`;
      }
    }
    const protectedBranches = new Set([
      ...DEFAULT_PROTECTED_BRANCHES,
      ...context.protectedBranches,
    ]);
    const refspecs = positionals.slice(1);
    if (refspecs.length === 0) {
      if (matchingForkTargets !== undefined) {
        return "Push to a contributor fork URL must specify an explicit refspec targeting the PR's head branch (e.g. `HEAD:<branch>`).";
      }
      if (context.currentBranch === null) {
        return "Refusing `git push` without an explicit refspec from detached HEAD via `t3_git_exec`.";
      }
      if (
        protectedBranches.has(context.currentBranch) ||
        (context.upstreamBranch !== null && protectedBranches.has(context.upstreamBranch))
      ) {
        return `Direct push to protected branch \`${context.upstreamBranch ?? context.currentBranch}\` is blocked via \`t3_git_exec\`. Confirm with the user first.`;
      }
    } else {
      for (const refspec of refspecs) {
        const trimmed = refspec.trim();
        if (trimmed.startsWith("+")) {
          return `Forced refspec push (\`${refspec}\`) is blocked via \`t3_git_exec\`; use \`--force-with-lease\` on a feature branch instead.`;
        }
        const colon = trimmed.indexOf(":");
        if (colon === 0) {
          return `Deleting remote ref (\`${refspec}\`) is blocked via \`t3_git_exec\`. Confirm with the user first.`;
        }
        if (hasForceWithLease && isTagPushRefspec(trimmed, context.localTags)) {
          return `Force-pushing tags (\`${refspec}\` with \`--force-with-lease\` / \`--force-if-includes\`) is blocked via \`t3_git_exec\`.`;
        }
        if (matchingForkTargets !== undefined) {
          const destBranch = resolvePushRefspecDestination(trimmed, context.currentBranch);
          if (
            destBranch === null ||
            !matchingForkTargets.some((target) => target.headBranch === destBranch)
          ) {
            return `Refspec \`${refspec}\` does not target an open PR's head branch with maintainer edits enabled on \`${remote}\`.`;
          }
          continue;
        }
        if (
          isProtectedPushRefspec(
            trimmed,
            context.currentBranch,
            context.upstreamBranch,
            protectedBranches,
          )
        ) {
          return `Direct push to protected branch (\`${refspec}\`) is blocked via \`t3_git_exec\`. Confirm with the user first.`;
        }
      }
    }
  }
  return undefined;
}

function isGitStackHelpOrVersion(args: ReadonlyArray<string>): boolean {
  if (args.length === 1 && STACK_HELP_ONLY_ARGS.has(args[0]!)) {
    return true;
  }
  if (args[0] === "help" && args.length <= 2) {
    return true;
  }
  if (
    args.length === 2 &&
    ALLOWED_STACK_SUBCOMMANDS.has(args[0]!) &&
    (args[1] === "--help" || args[1] === "-h")
  ) {
    return true;
  }
  return false;
}

export function isMutatingGitStackSubcommand(args: ReadonlyArray<string>): boolean {
  if (isGitStackHelpOrVersion(args)) return false;
  const sub = args[0];
  return sub !== undefined && MUTATING_STACK_SUBCOMMANDS.has(sub);
}

export function requiresPullRequestCapabilityForStack(args: ReadonlyArray<string>): boolean {
  const sub = args[0];
  if (sub === undefined) return false;
  if (isGitStackHelpOrVersion(args)) return false;
  if (sub === "push" || sub === "submit" || sub === "sync" || sub === "link") return true;
  if (sub === "unstack") {
    const { options } = splitOptionsAndPositionals(args.slice(1));
    if (!options.includes("--local")) return true;
  }
  return false;
}

export function validateGitStackArgs(args: ReadonlyArray<string>): string | undefined {
  if (args.length === 0) {
    return 'Pass at least one `gh stack` argument, e.g. `["view", "--json"]`.';
  }
  const sub = args[0]!;
  if (sub === "merge") {
    return "`gh stack merge` is blocked via `t3_git_stack`. Use `pull_request_merge` with `expectedHeadSha` (or confirm in the terminal).";
  }
  if (!ALLOWED_STACK_SUBCOMMANDS.has(sub)) {
    return `\`gh stack ${sub}\` is not allowed via \`t3_git_stack\`.`;
  }
  if (isGitStackHelpOrVersion(args)) return undefined;
  const { options } = splitOptionsAndPositionals(args.slice(1));
  if (options.some((arg) => arg === "--force" || hasShortFlag(arg, "f"))) {
    return "`--force` / `-f` is blocked via `t3_git_stack`.";
  }
  if (sub === "submit" && !options.includes("--auto")) {
    return "Pass `--auto` to `gh stack submit` so it runs non-interactively.";
  }
  return undefined;
}
