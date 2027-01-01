/** agent-device 0.22.21's flags that take a value, so subcommand and flag parsing can skip them. */
export const AGENT_DEVICE_VALUE_FLAGS: ReadonlyArray<string> = [
  "--activity",
  "--android-device-allowlist",
  "--app",
  "--app-group",
  "--app-url",
  "--appium-version",
  "--artifact",
  "--artifacts-dir",
  "--aws-app-arn",
  "--aws-device-arn",
  "--aws-interaction-mode",
  "--aws-project-arn",
  "--aws-region",
  "-b",
  "--baseline",
  "--bearer-token",
  "--build-key-env",
  "--builder",
  "--bundle-url",
  "--button",
  "--capture-backend",
  "--config",
  "--configuration",
  "--count",
  "--crop-on",
  "--custom-network",
  "-d",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--daemon-server-mode",
  "--daemon-transport",
  "--delay-ms",
  "--depth",
  "--device",
  "--device-baseline",
  "--device-mode",
  "--device-needs",
  "--device-orientation",
  "--dsym",
  "--duration-ms",
  "-e",
  "--env",
  "--form",
  "--fps",
  "--from",
  "--geo-location",
  "--header",
  "--hold-ms",
  "--host",
  "--image-tag",
  "--include",
  "--interval-ms",
  "--ios-simulator-device-set",
  "--ios-xctest-derived-data-path",
  "--ios-xctest-env-dir",
  "--ios-xctestrun-file",
  "--jitter-px",
  "--keyframes",
  "--kind",
  "--label",
  "--language",
  "--launch-args",
  "--launch-console",
  "--launch-url",
  "--lease-backend",
  "--lease-id",
  "--level",
  "--limit",
  "--listen-host",
  "--locale",
  "--match",
  "--max-build-minutes",
  "--max-minutes",
  "--max-passes",
  "--max-steps",
  "--max-usd",
  "--metro-host",
  "--metro-kind",
  "--metro-port",
  "--modifiers",
  "--needs",
  "--network-profile",
  "--on-error",
  "--os",
  "--os-version",
  "--out",
  "--pattern",
  "--pause-ms",
  "--pick",
  "--pixel-density",
  "--pixels",
  "--plan-digest",
  "--platform",
  "--pointer-count",
  "--port",
  "--probe-timeout-ms",
  "--project-root",
  "--provider",
  "--provider-app",
  "--provider-appium-version",
  "--provider-build",
  "--provider-custom-network",
  "--provider-device-orientation",
  "--provider-device-type",
  "--provider-egress-hosts",
  "--provider-geo-location",
  "--provider-language",
  "--provider-locale",
  "--provider-network-hosts",
  "--provider-network-profile",
  "--provider-os-version",
  "--provider-project",
  "--provider-session",
  "--provider-session-name",
  "--provider-timezone",
  "--proxy-base-url",
  "--public-base-url",
  "--public-origin",
  "--quality",
  "--reason",
  "--record-as",
  "--remote-config",
  "--reporter",
  "--report-junit",
  "--retention-ms",
  "--retries",
  "--run-id",
  "--runtime-file",
  "-s",
  "--scale",
  "--scheme",
  "--scope",
  "--screen-mask",
  "--search-path",
  "--send-file",
  "--serial",
  "--session",
  "--session-isolation",
  "--session-lock",
  "--settle-quiet",
  "--shard-all",
  "--shard-split",
  "--startup-timeout-ms",
  "--state-dir",
  "--status-host",
  "--steps",
  "--steps-file",
  "--surface",
  "--target",
  "--target-app",
  "--template",
  "--tenant",
  "--threshold",
  "--timeout",
  "--timezone",
  "--ttl-ms",
  "--udid",
  "--until",
  "--vendor",
  "--wait",
  "--xcode",
];

const VALUE_FLAGS: ReadonlySet<string> = new Set(AGENT_DEVICE_VALUE_FLAGS);

/** Simulator/emulator UI, app, and capture subcommands safe to auto-approve via `device_exec`. */
const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "action-button",
  "alert",
  "app-switcher",
  "apps",
  "appstate",
  "appswitcher",
  "audio",
  "audit",
  "back",
  "batch",
  "boot",
  "capabilities",
  "click",
  "clipboard",
  "close",
  "diff",
  "events",
  "fill",
  "find",
  "focus",
  "fold",
  "gesture",
  "get",
  "hardware-button",
  "home",
  "install",
  "is",
  "keyboard",
  "lock-screen",
  "logs",
  "long-press",
  "longpress",
  "network",
  "open",
  "orientation",
  "perf",
  "pinch",
  "press",
  "push",
  "react-native",
  "record",
  "reinstall",
  "relaunch",
  "rotate",
  "screenshot",
  "scroll",
  "scrollintoview",
  "settings",
  "shake",
  "snapshot",
  "swipe",
  "tap",
  "telephony",
  "trace",
  "trigger-app-event",
  "tv-remote",
  "type",
  "uninstall",
  "wait",
]);

/** Flags that override the bound device/session/daemon or touch arbitrary host paths. */
const DISALLOWED_FLAGS: ReadonlySet<string> = new Set([
  "--android-device-allowlist",
  "--artifacts-dir",
  "--aws-app-arn",
  "--aws-device-arn",
  "--aws-project-arn",
  "--aws-region",
  "--config",
  "-d",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--daemon-server-mode",
  "--daemon-transport",
  "--device",
  "--ios-simulator-device-set",
  "--ios-xctest-derived-data-path",
  "--ios-xctest-env-dir",
  "--ios-xctestrun-file",
  "--lease-backend",
  "--lease-id",
  "--listen-host",
  "--platform",
  "--project-root",
  "--provider",
  "--provider-app",
  "--provider-build",
  "--provider-project",
  "--provider-session",
  "--provider-session-name",
  "--proxy-base-url",
  "--public-base-url",
  "--public-origin",
  "--remote-config",
  "--report-junit",
  "--runtime-file",
  "--save-script",
  "-s",
  "--search-path",
  "--serial",
  "--session",
  "--session-isolation",
  "--session-lock",
  "--state-dir",
  "--status-host",
  "--steps-file",
  "--target",
  "--udid",
]);

const HOST_PATH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--artifact",
  "--baseline",
  "--device-baseline",
  "--dsym",
  "--launch-console",
  "--out",
  "--send-file",
]);

function splitFlag(arg: string): { readonly flag: string; readonly inlineValue?: string } {
  const eq = arg.indexOf("=");
  if (eq < 0) return { flag: arg };
  return { flag: arg.slice(0, eq), inlineValue: arg.slice(eq + 1) };
}

function parseAgentDeviceArgs(args: ReadonlyArray<string>) {
  const end = args.indexOf("--");
  const options = end < 0 ? [...args] : args.slice(0, end);
  const trailing = end < 0 ? [] : args.slice(end + 1);
  const positionals: Array<string> = [];
  const hostPaths: Array<string> = [];
  const disallowedFlags: Array<string> = [];
  const stepsJsons: Array<string> = [];

  for (let index = 0; index < options.length; index++) {
    const arg = options[index]!;
    if (arg.startsWith("-")) {
      const { flag, inlineValue } = splitFlag(arg);
      if (DISALLOWED_FLAGS.has(flag)) {
        disallowedFlags.push(flag);
      }
      if (inlineValue !== undefined) {
        if (HOST_PATH_VALUE_FLAGS.has(flag) && inlineValue !== "") hostPaths.push(inlineValue);
        if (flag === "--steps") stepsJsons.push(inlineValue);
        continue;
      }
      if (VALUE_FLAGS.has(flag)) {
        const value = options[index + 1];
        if (value !== undefined) {
          if (HOST_PATH_VALUE_FLAGS.has(flag) && value !== "") hostPaths.push(value);
          if (flag === "--steps") stepsJsons.push(value);
          index++;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  positionals.push(...trailing);
  const name = positionals[0] ?? "";
  const informational =
    (args.length === 1 && ["help", "--help", "-h", "--version", "version"].includes(args[0]!)) ||
    (args.length === 2 && args[0] === "help") ||
    (args.length === 2 &&
      ALLOWED_COMMANDS.has(args[0]!) &&
      (args[1] === "--help" || args[1] === "-h"));

  return { end, options, name, positionals, hostPaths, disallowedFlags, stepsJsons, informational };
}

function collectCommandHostPaths(
  command: string,
  positionals: ReadonlyArray<string>,
  target: Array<string>,
): string | undefined {
  if (command === "screenshot" && positionals[1] !== undefined) {
    target.push(positionals[1]);
  } else if (
    (command === "record" || command === "trace") &&
    positionals[1] === "start" &&
    positionals[2] !== undefined
  ) {
    target.push(positionals[2]);
  } else if (command === "install" || command === "reinstall") {
    if (positionals.length > 3) {
      return `\`${command}\` accepts at most \`<app>\` and \`<path>\` arguments via \`device_exec\`.`;
    }
    if (positionals.length === 2) {
      target.push(positionals[1]!);
    } else if (positionals.length === 3) {
      target.push(positionals[2]!);
    }
  } else if (
    command === "push" &&
    positionals[2] !== undefined &&
    !positionals[2].trimStart().startsWith("{") &&
    !positionals[2].trimStart().startsWith("[")
  ) {
    target.push(positionals[2]);
  }
  return undefined;
}

const BATCH_INPUT_PATH_KEYS: ReadonlySet<string> = new Set([
  "appPath",
  "artifactPath",
  "binaryPath",
  "file",
  "filePath",
  "out",
  "outPath",
  "outputPath",
  "path",
  "tracePath",
]);

function toKebabFlag(key: string): string {
  if (key.startsWith("-")) return key;
  return `--${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
}

function inspectBatchStepObject(
  command: string,
  fields: Record<string, unknown>,
  hostPaths: Array<string>,
): string | undefined {
  for (const [key, value] of Object.entries(fields)) {
    const flagName = toKebabFlag(key);
    const rawFlagName = key.startsWith("-") ? key : `--${key}`;
    if (DISALLOWED_FLAGS.has(flagName) || DISALLOWED_FLAGS.has(rawFlagName)) {
      return `Field \`${key}\` is not allowed inside \`device_exec\` batch steps.`;
    }
    if (typeof value !== "string" || value === "") continue;
    if (
      BATCH_INPUT_PATH_KEYS.has(key) ||
      HOST_PATH_VALUE_FLAGS.has(flagName) ||
      HOST_PATH_VALUE_FLAGS.has(rawFlagName)
    ) {
      hostPaths.push(value);
    } else if (
      command === "push" &&
      key === "payload" &&
      !value.trimStart().startsWith("{") &&
      !value.trimStart().startsWith("[")
    ) {
      hostPaths.push(value);
    }
  }
  return undefined;
}

function inspectBatchSteps(stepsJson: string, hostPaths: Array<string>): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stepsJson);
  } catch {
    return "`batch --steps` must be a valid JSON array of steps.";
  }
  if (!Array.isArray(parsed)) {
    return "`batch --steps` must be a JSON array of steps.";
  }
  for (const step of parsed) {
    if (typeof step !== "object" || step === null) {
      return "Each step in `batch --steps` must be an object.";
    }
    const record = step as Record<string, unknown>;
    const command = typeof record.command === "string" ? record.command : "";
    if (!ALLOWED_COMMANDS.has(command) || command === "batch") {
      return `Command \`${command}\` is not allowed inside \`device_exec\` batch steps.`;
    }
    if (typeof record.input === "object" && record.input !== null && !Array.isArray(record.input)) {
      const inputError = inspectBatchStepObject(
        command,
        record.input as Record<string, unknown>,
        hostPaths,
      );
      if (inputError !== undefined) return inputError;
    }
    const stepPositionals = Array.isArray(record.positionals)
      ? record.positionals.filter((value): value is string => typeof value === "string")
      : [];
    const pathError = collectCommandHostPaths(command, [command, ...stepPositionals], hostPaths);
    if (pathError !== undefined) return pathError;
    if (typeof record.flags === "object" && record.flags !== null && !Array.isArray(record.flags)) {
      const flagsError = inspectBatchStepObject(
        command,
        record.flags as Record<string, unknown>,
        hostPaths,
      );
      if (flagsError !== undefined) return flagsError;
    }
  }
  return undefined;
}

export function validateAgentDeviceExecArgs(args: ReadonlyArray<string>): {
  readonly error?: string;
  readonly hostPaths: ReadonlyArray<string>;
} {
  if (args.length === 0) {
    return {
      error: 'Pass at least one argument to `device_exec`, e.g. `["snapshot", "-i"]`.',
      hostPaths: [],
    };
  }
  const { name, positionals, hostPaths, disallowedFlags, stepsJsons, informational } =
    parseAgentDeviceArgs(args);
  if (disallowedFlags.length > 0) {
    return {
      error: `R5 Code binds the device target, connection, and session automatically; omit \`${disallowedFlags[0]}\`.`,
      hostPaths: [],
    };
  }
  if (informational) return { hostPaths: [] };
  if (!ALLOWED_COMMANDS.has(name)) {
    return {
      error: `Command \`${name}\` is not allowed via \`device_exec\`.`,
      hostPaths: [],
    };
  }
  const pathError = collectCommandHostPaths(name, positionals, hostPaths);
  if (pathError !== undefined) {
    return { error: pathError, hostPaths: [] };
  }
  if (name === "batch") {
    for (const stepsJson of stepsJsons) {
      const batchError = inspectBatchSteps(stepsJson, hostPaths);
      if (batchError !== undefined) {
        return { error: batchError, hostPaths: [] };
      }
    }
  }
  return { hostPaths };
}

export function prepareAgentDeviceExecArgs(
  args: ReadonlyArray<string>,
  boundArgs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const { end, options, informational } = parseAgentDeviceArgs(args);
  if (!informational) {
    for (let index = 0; index + 1 < boundArgs.length; index += 2) {
      options.push(boundArgs[index]!, boundArgs[index + 1]!);
    }
  }
  return end < 0 ? options : [...options, ...args.slice(end)];
}

export function agentDeviceExecEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ELECTRON_RUN_AS_NODE: "1" };
  delete env.AGENT_DEVICE_DAEMON_BASE_URL;
  delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
  delete env.AGENT_DEVICE_CONFIG;
  return env;
}
