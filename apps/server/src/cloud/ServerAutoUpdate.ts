import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as KeepAwake from "../background/KeepAwake.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

function readyDesktopUpdateVersion(state: DesktopUpdateState): string | null {
  if (!state.enabled || state.status !== "downloaded") return null;
  const version = state.downloadedVersion?.trim();
  if (!version || version === state.currentVersion || version === state.notAppliedVersion) {
    return null;
  }
  return version;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    if (serverConfig.devUrl !== undefined) return;

    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    const capability = ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: serverConfig.mode === "desktop",
      launcherManaged: launcher.managed,
    });
    const isDesktopManaged =
      capability === "desktop-managed" && serverConfig.desktopTelemetryControlFd !== undefined;
    const isBootService = capability === "boot-service" && launcher.protocol !== undefined;
    if (!isDesktopManaged && !isBootService) return;

    const policy = yield* ManagedPolicy.ManagedPolicy;
    const settings = yield* Settings.ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const desktopTelemetryReceiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;

    const attempted = new Set<string>();
    if (
      isBootService &&
      launcher.lastUpdateOutcome !== undefined &&
      (launcher.lastUpdateOutcome.status === "rolled-back" ||
        launcher.lastUpdateOutcome.status === "failed")
    ) {
      attempted.add(launcher.lastUpdateOutcome.targetVersion);
    }

    const isEligible = Effect.gen(function* () {
      const current = yield* settings.getSettings;
      return (
        current.autoInstallUpdatesAfterIdleMinutes !== null && !(yield* KeepAwake.hasProviderWork)
      );
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed(() => false),
    );

    const idleMinutes = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.map((value) => value.autoInstallUpdatesAfterIdleMinutes),
          Effect.orElseSucceed(() => null),
        );
        return Stream.concat(
          Stream.succeed(current),
          Stream.map(changes, (value) => value.autoInstallUpdatesAfterIdleMinutes),
        );
      }),
    );

    const busy = yield* KeepAwake.activeWork(KeepAwake.hasProviderWork);

    const readyVersion: Stream.Stream<string | null> = isDesktopManaged
      ? Stream.unwrap(
          Effect.map(desktopTelemetryReceiver.desktopUpdates, ({ latest, changes }) =>
            Stream.concat(Stream.succeed(Option.getOrUndefined(latest)), changes).pipe(
              Stream.map((report) =>
                report === undefined || managedUpdateRefusal(policy.document) !== undefined
                  ? null
                  : readyDesktopUpdateVersion(report.state),
              ),
            ),
          ),
        )
      : Stream.unwrap(
          Effect.map(selfUpdate.stagedUpdates, ({ latest, changes }) =>
            Stream.concat(Stream.succeed(latest), changes).pipe(
              Stream.map(
                Option.match({
                  onNone: () => null,
                  onSome: (version) =>
                    managedUpdateRefusal(policy.document, cliReleaseChannelOf(version)) ===
                    undefined
                      ? version
                      : null,
                }),
              ),
            ),
          ),
        );

    const install = Effect.fn("ServerAutoUpdate.install")(function* (targetVersion: string) {
      return yield* Effect.gen(function* () {
        const result = yield* selfUpdate.update({ targetVersion });
        if (result.method === "desktop-app") {
          const token = result.desktopUpdateToken;
          if (token === undefined) return "attempted" as const;
          if (!(yield* isEligible)) {
            yield* desktopTelemetryReceiver.cancelDesktopUpdate(token).pipe(Effect.ignore);
            return "deferred" as const;
          }
          yield* Effect.logInfo("Auto-installing desktop update after idle period.", {
            targetVersion,
          });
          return yield* selfUpdate.commitDesktopUpdate(token);
        }
        yield* Effect.logInfo("Auto-installing server update after idle period.", {
          targetVersion,
          updateId: result.updateId,
        });
        return "attempted" as const;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Automatic update install failed.", {
            targetVersion,
            reason: error.message,
          }).pipe(Effect.as("attempted" as const)),
        ),
        Effect.catchDefect((defect) =>
          Effect.logWarning("Automatic update install failed unexpectedly.", {
            targetVersion,
            defect,
          }).pipe(Effect.as("attempted" as const)),
        ),
      );
    });

    // Any thread work or setting change resets the idle countdown; changing the delay in Settings
    // never triggers an immediate restart.
    const idleEligible = Stream.zipLatestWith(idleMinutes, busy, (minutes, isBusy) =>
      isBusy ? null : minutes,
    ).pipe(
      Stream.changes,
      Stream.switchMap((minutes) =>
        minutes === null
          ? Stream.succeed(false)
          : Stream.concat(
              Stream.succeed(false),
              Stream.fromEffect(Effect.as(Effect.sleep(Duration.minutes(minutes)), true)),
            ),
      ),
      Stream.changes,
    );

    const targets = Stream.zipLatestWith(
      idleEligible,
      readyVersion.pipe(Stream.changes),
      (eligible, version) => (eligible ? version : null),
    ).pipe(Stream.filter((version): version is string => version !== null));

    yield* forkParked(
      Stream.runForEach(targets, (version) =>
        Effect.gen(function* () {
          if (attempted.has(version)) return;
          if (!(yield* isEligible)) return;
          attempted.add(version);
          if ((yield* install(version)) === "deferred") attempted.delete(version);
        }),
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("Server auto-update watcher stopped.", { cause }),
        ),
      ),
    );
  }),
);
