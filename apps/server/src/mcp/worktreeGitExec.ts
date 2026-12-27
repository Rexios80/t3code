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

export interface GitExecValidationContext {
  readonly currentBranch: string | null;
  readonly upstreamBranch: string | null;
  readonly configuredRemotes: ReadonlySet<string>;
  readonly protectedBranches: ReadonlySet<string>;
  readonly localTags?: ReadonlySet<string>;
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
    if (arg === "--force") {
      return "`git tag -f` / `--force` is blocked via `t3_git_exec` because it overwrites existing tags.";
    }
    if (arg === "--delete") {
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
  if (target === "HEAD" && currentBranch !== null && protectedBranches.has(currentBranch)) {
    return true;
  }
  return false;
}

export function extractGitSubcommand(args: ReadonlyArray<string>): {
  readonly subcommand: string | undefined;
  readonly subcommandIndex: number;
  readonly globalArgs: ReadonlyArray<string>;
} {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) {
      return {
        subcommand: arg,
        subcommandIndex: index,
        globalArgs: args.slice(0, index),
      };
    }
  }
  return { subcommand: undefined, subcommandIndex: -1, globalArgs: args };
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
  const { subcommand, subcommandIndex, globalArgs } = extractGitSubcommand(args);
  if (globalArgs.length === 1 && (globalArgs[0] === "--version" || globalArgs[0] === "--help")) {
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
      arg === "--upload-pack" ||
      arg.startsWith("--upload-pack=") ||
      arg === "--receive-pack" ||
      arg.startsWith("--receive-pack=") ||
      arg === "--exec" ||
      arg.startsWith("--exec=") ||
      arg === "--config-env" ||
      arg.startsWith("--config-env=") ||
      arg === "--ext-diff"
    ) {
      return `Flag \`${arg}\` is not allowed via \`t3_git_exec\`.`;
    }
  }
  if (
    subcommand === "rebase" &&
    options.some((arg) => hasShortFlag(arg, "x") || arg === "--exec" || arg.startsWith("--exec="))
  ) {
    return "Arbitrary `--exec` / `-x` commands on `git rebase` are not allowed via `t3_git_exec`.";
  }
  if (
    ["add", "checkout", "rebase", "reset", "restore", "stash"].includes(subcommand) &&
    options.some(
      (arg) =>
        hasShortFlag(arg, "i") ||
        arg === "--interactive" ||
        hasShortFlag(arg, "p") ||
        arg === "--patch",
    )
  ) {
    return `Interactive flags (\`-i\` / \`-p\`) are not supported in \`t3_git_exec\`.`;
  }
  if (subcommand === "reset" && options.some((arg) => arg === "--hard" || arg === "--merge")) {
    return "`git reset --hard` and `--merge` are blocked via `t3_git_exec` because they discard uncommitted changes.";
  }
  if (
    (subcommand === "checkout" || subcommand === "switch") &&
    options.some((arg) => hasShortFlag(arg, "f") || arg === "--force")
  ) {
    return `\`git ${subcommand} --force\` is blocked via \`t3_git_exec\` because it discards uncommitted changes.`;
  }
  if (
    subcommand === "branch" &&
    options.some((arg) => hasShortFlag(arg, "D") || hasShortFlag(arg, "f") || arg === "--force")
  ) {
    return "`git branch -D` / `--force` is blocked via `t3_git_exec`; use `-d` for merged branches or confirm with the user.";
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
      return "Only local `git config` writes for `rerere.enabled` or `remote.pushDefault` are allowed via `t3_git_exec`.";
    }
    const [key, value] = positionals;
    const validRerere = key === "rerere.enabled" && (value === "true" || value === "false");
    const validPushDefault =
      key === "remote.pushDefault" && value !== undefined && context.configuredRemotes.has(value);
    if (positionals.length !== 2 || (!validRerere && !validPushDefault)) {
      return "Only `git config [--local] rerere.enabled <true|false>` or `git config [--local] remote.pushDefault <configured-remote>` is allowed via `t3_git_exec`.";
    }
  }
  if (subcommand === "fetch" || subcommand === "pull" || subcommand === "ls-remote") {
    const { options: remoteOptions, positionals } = splitOptionsAndPositionals(
      rest,
      REMOTE_FETCH_VALUE_FLAGS,
    );
    const hasAll = remoteOptions.some((arg) => arg === "--all");
    const hasMultiple = remoteOptions.some((arg) => arg === "--multiple");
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
        arg === "--all" ||
        arg === "--mirror" ||
        arg === "--tags" ||
        arg === "--repo" ||
        arg.startsWith("--repo=")
      ) {
        return `\`git push ${arg}\` is blocked via \`t3_git_exec\`.`;
      }
      if (arg === "--delete" || hasShortFlag(arg, "d")) {
        return "Deleting remote refs via `t3_git_exec` is blocked. Confirm with the user first.";
      }
      if (arg === "--force" || hasShortFlag(arg, "f")) {
        return "`git push --force` is blocked via `t3_git_exec`; use `--force-with-lease` on a feature branch instead.";
      }
      if (
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease=") ||
        arg === "--force-if-includes"
      ) {
        hasForceWithLease = true;
      }
    }
    const remote = positionals[0];
    if (remote !== undefined && !context.configuredRemotes.has(remote)) {
      return `Remote \`${remote}\` is not a configured git remote in this repository. Arbitrary URLs are blocked via \`t3_git_exec\`.`;
    }
    const protectedBranches = new Set([
      ...DEFAULT_PROTECTED_BRANCHES,
      ...context.protectedBranches,
    ]);
    const refspecs = positionals.slice(1);
    if (refspecs.length === 0) {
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
        if (isProtectedPushRefspec(trimmed, context.currentBranch, protectedBranches)) {
          return `Direct push to protected branch (\`${refspec}\`) is blocked via \`t3_git_exec\`. Confirm with the user first.`;
        }
      }
    }
  }
  return undefined;
}

export function isMutatingGitStackSubcommand(args: ReadonlyArray<string>): boolean {
  const sub = args[0];
  return sub !== undefined && MUTATING_STACK_SUBCOMMANDS.has(sub);
}

export function requiresPullRequestCapabilityForStack(args: ReadonlyArray<string>): boolean {
  const sub = args[0];
  if (sub === undefined) return false;
  if (args.includes("--help") || args.includes("-h")) return false;
  if (sub === "push" || sub === "submit" || sub === "sync" || sub === "link") return true;
  if (sub === "unstack" && !args.includes("--local")) return true;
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
  const isHelp =
    sub === "help" ||
    sub === "--help" ||
    sub === "-h" ||
    sub === "version" ||
    sub === "--version" ||
    args.includes("--help") ||
    args.includes("-h");
  if (isHelp) return undefined;
  const { options } = splitOptionsAndPositionals(args.slice(1));
  if (options.some((arg) => arg === "--force" || hasShortFlag(arg, "f"))) {
    return "`--force` / `-f` is blocked via `t3_git_stack`.";
  }
  if (sub === "submit" && !args.includes("--auto")) {
    return "Pass `--auto` to `gh stack submit` so it runs non-interactively.";
  }
  return undefined;
}
