import { HostSleepError } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as KeepAwake from "./KeepAwake.ts";

// Lets the RPC response flush and any KeepAwake inhibitor exit before suspending the host.
const SLEEP_DISPATCH_DELAY = Duration.millis(250);
// Avoids racing an asynchronous OS suspend (e.g. `systemctl suspend --no-block`) with a fresh inhibitor.
const INHIBITOR_RESUME_DELAY = Duration.seconds(5);

// SetSuspendState(hibernate=false, forceCritical=false, disableWakeEvent=false) enters sleep rather than hibernate.
const WINDOWS_SLEEP_SCRIPT = `$t = Add-Type -Name PowerSleep -Namespace T3 -PassThru -MemberDefinition '[DllImport("powrprof.dll", SetLastError = true)] public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);'; if (-not $t::SetSuspendState($false, $false, $false)) { exit 1 }`;

interface HostSleepCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const isWslKernel = Effect.fn("HostSleep.isWslKernel")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString("/proc/sys/kernel/osrelease").pipe(
    Effect.map((release) => release.toLowerCase().includes("microsoft")),
    Effect.orElseSucceed(() => false),
  );
});

const resolveHostSleepCommand = Effect.fn("HostSleep.resolveCommand")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin") {
    return { command: "pmset", args: ["sleepnow"] } satisfies HostSleepCommand;
  }
  if (platform === "win32") {
    return {
      command: windowsPowerShellPath(yield* HostProcess.Environment),
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SLEEP_SCRIPT],
    } satisfies HostSleepCommand;
  }
  if (platform === "linux") {
    if (yield* isWslKernel()) {
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SLEEP_SCRIPT],
      } satisfies HostSleepCommand;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const hasSystemd = yield* fileSystem
      .exists("/run/systemd/system")
      .pipe(Effect.orElseSucceed(() => false));
    if (hasSystemd) {
      return { command: "systemctl", args: ["suspend", "--no-block"] } satisfies HostSleepCommand;
    }
  }
  return undefined;
});

/** Whether this host has a supported OS sleep mechanism. */
export const isHostSleepSupported = Effect.fn("HostSleep.isSupported")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin" || platform === "win32") return true;
  if (platform !== "linux") return false;
  if (yield* isWslKernel()) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.exists("/run/systemd/system").pipe(Effect.orElseSucceed(() => false));
});

export class HostSleep extends Context.Service<
  HostSleep,
  {
    readonly sleep: Effect.Effect<void, HostSleepError>;
  }
>()("t3/background/HostSleep") {}

const make = Effect.gen(function* () {
  const command = yield* resolveHostSleepCommand();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const keepAwake = yield* KeepAwake.KeepAwake;
  const serviceScope = yield* Effect.scope;
  const sleepingRef = yield* Ref.make(false);

  const sleep = Effect.gen(function* () {
    if (command === undefined) {
      return yield* new HostSleepError({
        reason: "Putting this machine to sleep is not supported on this platform.",
      });
    }
    const alreadySleeping = yield* Ref.modify(sleepingRef, (current) => [current, true] as const);
    if (alreadySleeping) return;

    const runSleep = Effect.gen(function* () {
      yield* keepAwake.suspend;
      yield* Effect.sleep(SLEEP_DISPATCH_DELAY);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(command.command, command.args, {
              detached: false,
              shell: false,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "pipe",
            }),
          );
          const stderr = yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.mkString,
            Effect.forkScoped,
          );
          const exitCode = yield* child.exitCode;
          if (Number(exitCode) !== 0) {
            yield* Effect.logWarning("host sleep command exited with non-zero status", {
              command: command.command,
              exitCode: Number(exitCode),
              stderr: (yield* Fiber.join(stderr)).trim().slice(0, 500),
            });
          }
        }),
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("host sleep command failed", { cause })),
      );
      yield* Effect.sleep(INHIBITOR_RESUME_DELAY);
    }).pipe(Effect.ensuring(keepAwake.resume.pipe(Effect.andThen(Ref.set(sleepingRef, false)))));

    yield* Effect.forkIn(runSleep, serviceScope);
    yield* Effect.logInfo("Putting host machine to sleep");
  }).pipe(Effect.withSpan("HostSleep.sleep"));

  return HostSleep.of({ sleep });
});

export const layer = Layer.effect(HostSleep, make);
