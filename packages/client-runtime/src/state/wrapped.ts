import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import { WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import {
  type WrappedMachineSource,
  wrappedMachines,
  wrappedSpendSince,
} from "@t3tools/shared/wrappedMachines";
import {
  buildWrappedReport,
  WRAPPED_MIN_PROMPTS,
  type WrappedReport,
} from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type createServerEnvironmentAtoms, isUnknownRequestTag } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import { type UsageAccessPrompt, unansweredUsageAccessRequests } from "./usageAccess.ts";

export interface WrappedAtomOptions {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: ReturnType<typeof createEnvironmentSessionAtoms>["sessionStateAtom"];
  readonly server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "configValueAtom" | "usageSummary" | "wrappedHistory"
  >;
}

type SessionState = Atom.Type<ReturnType<WrappedAtomOptions["sessionStateAtom"]>>;

const canReadWrapped = (session: Extract<SessionState, { readonly _tag: "Success" }>) =>
  sessionGrantsScope(session.value, AuthDiagnosticsReadScope) &&
  sessionGrantsScope(session.value, AuthOrchestrationReadScope);

/**
 * What a machine can add to Wrapped. `outdated` runs an R5 Code from before Wrapped, and `denied`
 * is connected without permission to read its history.
 */
export type WrappedMachineStatus =
  | "ready"
  | "loading"
  | "offline"
  | "outdated"
  | "denied"
  | "failed";

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: WrappedMachineStatus;
}

/** The phones' start page. It is a slide, so it has one look in light and dark mode. */
export const WRAPPED_START = {
  bg: "#D5C4FF",
  water: "#C6B1FA",
  ink: "#1C1036",
  dim: "rgba(28,16,54,0.68)",
  accent: "#3B1A9E",
} as const;

export const T3_WORDMARK_PATH =
  "M29.977 56.000L17.876 33.774L13.288 33.774L13.288 56.000L0.000 56.000L0.000 0.000L21.356 0.000Q25.390 0.000 29.226 0.831Q33.062 1.661 36.107 3.638Q39.153 5.616 40.972 8.859Q42.791 12.102 42.791 16.927Q42.791 22.621 39.706 26.497Q36.621 30.373 31.164 32.034L45.797 56.000ZM29.424 17.164Q29.424 15.186 28.593 13.960Q27.763 12.734 26.458 12.062Q25.153 11.390 23.531 11.153Q21.910 10.915 20.407 10.915L13.209 10.915L13.209 23.966L19.616 23.966Q21.277 23.966 23.017 23.689Q24.757 23.412 26.181 22.701Q27.605 21.989 28.514 20.644Q29.424 19.299 29.424 17.164ZM93.867 37.492Q93.867 42.633 92.047 46.390Q90.228 50.147 87.183 52.599Q84.138 55.051 80.262 56.277Q76.386 57.503 72.273 57.503Q68.477 57.503 65.036 56.514Q61.595 55.525 58.788 53.706Q55.980 51.887 53.963 49.237Q51.946 46.588 50.997 43.266L63.098 39.548Q63.968 42.475 66.381 44.373Q68.793 46.271 72.115 46.271Q75.516 46.271 78.008 44.215Q80.499 42.158 80.499 38.124Q80.499 35.672 79.471 34.011Q78.443 32.350 76.821 31.362Q75.200 30.373 73.144 29.977Q71.087 29.582 69.031 29.582Q66.025 29.582 62.189 30.254Q58.353 30.927 55.347 32.034L56.692 0.000L91.019 0.000L91.019 11.390L68.477 11.390L68.002 20.249Q69.268 19.932 70.810 19.814Q72.353 19.695 73.618 19.695Q77.810 19.695 81.528 20.802Q85.245 21.910 87.974 24.164Q90.703 26.418 92.285 29.740Q93.867 33.062 93.867 37.492Z";

const STATUS_ORDER = ["ready", "loading", "outdated", "denied", "failed", "offline"] as const;

const byShortLabel = (a: { readonly label: string }, b: { readonly label: string }) =>
  a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label);

/** One row per machine name. A machine saved twice shows its better connection. */
export function deduplicateWrappedEnvironments<
  T extends Pick<EnvironmentWrappedStatus, "label" | "status">,
>(environments: readonly T[]): readonly T[] {
  const byLabel = new Map<string, T>();
  for (const env of environments) {
    const key = env.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || STATUS_ORDER.indexOf(env.status) < STATUS_ORDER.indexOf(existing.status)) {
      byLabel.set(key, env);
    }
  }
  return Array.from(byLabel.values()).sort(byShortLabel);
}

/** The account's T3 Connect machines this device can still add: one per name, none already reachable. */
export function connectableWrappedEnvironments(
  saved: readonly EnvironmentWrappedStatus[],
  discovered: Iterable<{ readonly environment: RelayClientEnvironmentRecord }>,
): readonly RelayClientEnvironmentRecord[] {
  const savedIds = new Set(saved.map((env) => env.environmentId));
  const labels = new Set(
    saved.flatMap((env) => (env.status === "offline" ? [] : [env.label.trim().toLowerCase()])),
  );
  const connectable: RelayClientEnvironmentRecord[] = [];
  for (const { environment } of discovered) {
    const label = environment.label.trim().toLowerCase();
    if (savedIds.has(environment.environmentId) || labels.has(label)) continue;
    labels.add(label);
    connectable.push(environment);
  }
  return connectable.sort(byShortLabel);
}

/** Model names come from other machines, so no JSON may close its script or open another. */
const inlineJson = (json: string) => json.replaceAll("<", "\\u003c");

const inlineScript = (js: string) => js.replace(/<(\/script|!--)/gi, "<\\$1");

/** The generated Wrapped page as one HTML document, for a mobile app's web view. */
export function wrappedWebDocument(input: {
  readonly bundle: {
    readonly js: string;
    readonly css: string;
    readonly translations: Readonly<Record<string, string>>;
  };
  readonly report: WrappedReport;
  readonly appearance: "light" | "dark";
  readonly locale: string;
  readonly background: string;
  readonly insets?: { readonly top: number; readonly bottom: number };
  /** The app can put the card in the photo library, where its web view cannot copy an image. */
  readonly savesImages?: boolean;
}): string {
  const globals = {
    __WRAPPED_REPORT__: input.report,
    __WRAPPED_INSETS__: input.insets ?? { top: 0, bottom: 0 },
    __WRAPPED_APPEARANCE__: input.appearance,
    __WRAPPED_LOCALE__: input.locale,
    __WRAPPED_SAVES__: input.savesImages === true,
  };
  const translations = input.bundle.translations[input.locale] ?? "{}";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- page markup, not copy
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
  <style>
    html,body,#root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${input.background};-webkit-user-select:none;user-select:none}
  </style>
  <style>${input.bundle.css}</style>
</head>
<body>
  <div id="root"></div>
  <script>
    Object.assign(window,${inlineJson(JSON.stringify(globals))},{__WRAPPED_TRANSLATIONS__:${inlineJson(translations)}});
  </script>
  <script>${inlineScript(input.bundle.js)}</script>
</body>
</html>`;
}

export interface WrappedView {
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
  /** A machine is still being read. The story can start without it once `isPending` ends. */
  readonly isLoading: boolean;
  /** Everything the ready machines know, as one year. Null while `isPending`. */
  readonly report: WrappedReport | null;
  /** Agents that wait for permission before their spend outside R5 Code can count. */
  readonly accessPrompts: ReadonlyArray<UsageAccessPrompt>;
}

/** How long the start page waits for every machine before it offers to start without the rest. */
const PATIENCE = "5 seconds";

/** A first scan of every agent's history can take minutes. The story starts without it after this. */
const USAGE_PATIENCE = "8 seconds";

const LAST_AT = Date.parse(WRAPPED_UNTIL) - 1;
const utcDay = (at: number) => UsageDay.make(DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at)));

export function createWrappedViewAtom(options: WrappedAtomOptions) {
  return Atom.family((timeZone: string) => {
    // Adding up a year takes over 100 ms with many machines, and this atom follows every
    // connection, setting and usage update of each one.
    let built: {
      readonly histories: ReadonlyArray<WrappedMachineSource["history"]>;
      readonly report: WrappedReport;
    } | null = null;
    const buildReport = (histories: ReadonlyArray<WrappedMachineSource["history"]>) => {
      if (
        built?.histories.length !== histories.length ||
        histories.some((history, index) => history !== built?.histories[index])
      ) {
        built = { histories, report: buildWrappedReport(histories, timeZone) };
      }
      return built.report;
    };
    const patienceAtom = Atom.make(Effect.sleep(PATIENCE));
    // An answer starts a new scan, so each number of open questions has its own wait.
    const usagePatienceAtom = Atom.family((_openQuestions: number) =>
      Atom.make(Effect.sleep(USAGE_PATIENCE)),
    );
    return Atom.make((get): WrappedView => {
      const sources: WrappedMachineSource[] = [];
      const read = (
        environmentId: EnvironmentId,
        { connection, entry, serverConfig }: EnvironmentPresentation,
      ): WrappedMachineStatus => {
        const { label } = entry.target;
        const isConnected = connection.phase === "connected";
        const session = isConnected ? get(options.sessionStateAtom(environmentId)) : null;
        if (session?._tag === "Success" && !canReadWrapped(session)) return "denied";
        // A saved year answers at once, also for a machine that is offline now.
        const result = get(options.server.wrappedHistory({ environmentId, input: {} }));
        // Reading it again can fail, and the saved year is still good then.
        const history = Option.getOrNull(AsyncResult.value(result));
        if (history !== null) {
          sources.push({
            environmentId,
            label,
            kind: resolveEnvironmentMachineKind(serverConfig),
            history,
            usage: null,
            hasUnreadAgents: false,
          });
          // The story keeps the report it starts with, so a year with only UTC days waits for the
          // read that replaces it.
          const isReplacing =
            session !== null &&
            session._tag !== "Failure" &&
            result.waiting &&
            history.spend !== undefined &&
            history.spend.byQuarterHour === undefined;
          return isReplacing ? "loading" : "ready";
        }
        if (session === null) {
          // A manual retry starts at "connecting". Background backoff can last indefinitely.
          return connection.phase === "connecting" && serverConfig?.environment.alwaysOn !== false
            ? "loading"
            : "offline";
        }
        if (session._tag === "Initial") return "loading";
        if (session._tag !== "Success") return "failed";
        if (result._tag !== "Failure" || result.waiting) return "loading";
        return isUnknownRequestTag(result.cause) ? "outdated" : "failed";
      };
      const environments = Array.from(
        get(options.presentationsAtom),
        ([environmentId, presentation]): EnvironmentWrappedStatus => ({
          environmentId,
          label: presentation.entry.target.label,
          status: read(environmentId, presentation),
        }),
      );
      const isReading =
        environments.some(({ status }) => status === "loading") &&
        (sources.length === 0 || get(patienceAtom)._tag !== "Success");
      const report =
        isReading || sources.length === 0
          ? null
          : buildReport(sources.map(({ history }) => history));
      // Without a story, or a Spend slide to compare with, there is nothing to ask permission for.
      const since =
        report?.spend && report.prompts >= WRAPPED_MIN_PROMPTS
          ? wrappedSpendSince(sources.map(({ history }) => history))
          : null;
      const accessPrompts: UsageAccessPrompt[] = [];
      const counting = new Set<EnvironmentId>();
      const readUsage = (source: WrappedMachineSource, sinceAt: number): UsageSummary | null => {
        const { environmentId, label } = source;
        // Servers that old can read every agent's history without asking first.
        if (source.history.fromThreads === 1) return null;
        const session = get(options.sessionStateAtom(environmentId));
        if (session._tag === "Success" && !canReadWrapped(session)) return null;
        // As with its history, a machine that is offline counts what was read from it before.
        const result = get(
          options.server.usageSummary({
            environmentId,
            // R5 Code's own spend starts and ends on UTC days, so the rest has to as well.
            input: { sinceDay: utcDay(sinceAt), untilDay: utcDay(LAST_AT), timeZone: "UTC" },
          }),
        );
        if (session._tag === "Success" && (result._tag === "Initial" || result.waiting)) {
          counting.add(environmentId);
        }
        if (result._tag !== "Success") return null;
        const isScanning = result.value.sources.some(({ refreshing }) => refreshing);
        if (isScanning) counting.add(environmentId);
        for (const { instanceId, driver } of unansweredUsageAccessRequests({
          canAnswer:
            session._tag === "Success" &&
            sessionGrantsScope(session.value, AuthProvidersManageScope),
          summary: result.value,
          config: get(options.server.configValueAtom(environmentId)),
        })) {
          accessPrompts.push({ environmentId, environmentLabel: label, instanceId, driver });
        }
        // Half a scan would make R5 Code's share look too large.
        return isScanning ? null : result.value;
      };
      const counted =
        since === null
          ? sources
          : sources.map((source) => {
              const { environmentId } = source;
              const config = get(options.server.configValueAtom(environmentId));
              const usage = readUsage(source, since);
              return {
                ...source,
                usage,
                hasUnreadAgents:
                  accessPrompts.some((prompt) => prompt.environmentId === environmentId) ||
                  config?.providers.some(
                    ({ instanceId, enabled }) =>
                      enabled &&
                      config.settings.providerInstances[instanceId]?.usageAccess === "denied",
                  ) === true,
              };
            });
      const isPending =
        isReading ||
        (counting.size > 0 && get(usagePatienceAtom(accessPrompts.length))._tag !== "Success");
      const machines = wrappedMachines(counted);
      const shown = environments.map((env): EnvironmentWrappedStatus =>
        counting.has(env.environmentId) ? { ...env, status: "loading" } : env,
      );
      return {
        environments: shown,
        isPending,
        isLoading: shown.some(({ status }) => status === "loading"),
        accessPrompts,
        report:
          isPending || report === null ? null : { ...report, ...(machines ? { machines } : {}) },
      };
    }).pipe(Atom.withLabel(`wrapped:${timeZone}`));
  });
}
