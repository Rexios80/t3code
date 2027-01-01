export type AgentAwarenessPlatform = "ios" | "android";
export type ApnsEnvironment = "sandbox" | "production";
export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface AgentAwarenessPreferences {
  readonly liveActivitiesEnabled: boolean;
  readonly notificationsEnabled: boolean;
  readonly notifyOnApproval: boolean;
  readonly notifyOnInput: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnFailure: boolean;
}

export interface AgentActivityState {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

export interface AgentActivityAggregateRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly modelTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly status: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

export interface AgentActivityAggregateState {
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<AgentActivityAggregateRow>;
}

export interface AgentActivityAlert {
  readonly title: string;
  readonly body: string;
}

export interface ApnsNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly deepLink: string;
  readonly phase: AgentAwarenessPhase;
  readonly updatedAt: string;
}

export const TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS = 15 * 60 * 1_000;
const RUNNING_AGENT_ACTIVITY_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_AGENT_ACTIVITY_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;
export const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
const MAX_ACTIVITY_ROWS = 5;
export const MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS = 15_000;
export const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;

export function isTerminalPhase(state: Pick<AgentActivityState, "phase">): boolean {
  return state.phase === "completed" || state.phase === "failed";
}

export function isAlertablePhase(phase: AgentAwarenessPhase): boolean {
  return (
    phase === "waiting_for_approval" ||
    phase === "waiting_for_input" ||
    phase === "completed" ||
    phase === "failed"
  );
}

export function agentActivityExpiresAt(
  state: Pick<AgentActivityState, "phase" | "updatedAt">,
): number {
  const updatedAtMs = Date.parse(state.updatedAt);
  if (Number.isNaN(updatedAtMs)) return Number.NaN;
  if (isTerminalPhase(state)) return updatedAtMs + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS;
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_AGENT_ACTIVITY_ROW_TTL_MS
      : WAITING_AGENT_ACTIVITY_ROW_TTL_MS;
  return updatedAtMs + ttlMs;
}

export function isExpiredAgentActivityState(
  state: Pick<AgentActivityState, "phase" | "updatedAt">,
  nowMs: number,
): boolean {
  const expiresAt = agentActivityExpiresAt(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
}

export function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return (
    trimmed
      .slice(0, maxLength - 3)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + "..."
  );
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

export function statusForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

export function activityPhasePriority(phase: AgentAwarenessPhase): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "completed") return 2;
  if (phase === "starting" || phase === "running") return 3;
  return 4;
}

function updatedAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function compareActivityByPriority(
  a: Pick<AgentActivityState, "phase" | "updatedAt">,
  b: Pick<AgentActivityState, "phase" | "updatedAt">,
): number {
  const byPhase = activityPhasePriority(a.phase) - activityPhasePriority(b.phase);
  if (byPhase !== 0) return byPhase;
  const aMs = updatedAtMs(a.updatedAt);
  const bMs = updatedAtMs(b.updatedAt);
  if (aMs !== bMs) return bMs > aMs ? 1 : -1;
  return a.updatedAt === b.updatedAt ? 0 : b.updatedAt > a.updatedAt ? 1 : -1;
}

function sanitizeRow(row: AgentActivityAggregateRow): AgentActivityAggregateRow {
  return {
    ...row,
    projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
    deepLink: sanitizeDeepLink(row.deepLink),
  };
}

function sanitizeAggregate(aggregate: AgentActivityAggregateState): AgentActivityAggregateState {
  return {
    ...aggregate,
    title: truncateText(aggregate.title, MAX_SUMMARY_TEXT_LENGTH),
    subtitle: truncateText(aggregate.subtitle, MAX_SUMMARY_TEXT_LENGTH),
    activities: aggregate.activities.slice(0, MAX_ACTIVITY_ROWS).map(sanitizeRow),
  };
}

function aggregateRowForState(state: AgentActivityState): AgentActivityAggregateRow {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  };
}

function isRecentTerminalState(state: AgentActivityState, nowMs: number): boolean {
  if (!isTerminalPhase(state)) return false;
  const updatedAtMs = Date.parse(state.updatedAt);
  return (
    !Number.isNaN(updatedAtMs) && nowMs - updatedAtMs <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
  );
}

export function aggregateExpiresAt(aggregate: AgentActivityAggregateState): number {
  return Math.max(0, ...aggregate.activities.map((row) => agentActivityExpiresAt(row)));
}

export function makeAggregateState(input: {
  readonly activeStates: ReadonlyArray<AgentActivityState>;
  readonly terminalState: AgentActivityState | null;
  readonly nowMs: number;
}): AgentActivityAggregateState | null {
  const activeStates = input.activeStates.filter(
    (state) => !isTerminalPhase(state) && !isExpiredAgentActivityState(state, input.nowMs),
  );
  if (activeStates.length === 0) {
    if (input.terminalState !== null) {
      return sanitizeAggregate({
        title: "R5 Code",
        subtitle:
          input.terminalState.phase === "failed" ? "Agent work failed" : "Agent work completed",
        activeCount: 0,
        updatedAt: input.terminalState.updatedAt,
        activities: [aggregateRowForState(input.terminalState)],
      });
    }
    const recentTerminal = input.activeStates
      .filter((state) => isRecentTerminalState(state, input.nowMs))
      .sort(compareActivityByPriority);
    const top = recentTerminal[0];
    if (!top) return null;
    const updatedAt = recentTerminal.reduce((latest, state) =>
      updatedAtMs(state.updatedAt) > updatedAtMs(latest.updatedAt) ? state : latest,
    ).updatedAt;
    return sanitizeAggregate({
      title: "R5 Code",
      subtitle: top.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRowForState),
    });
  }
  const sortedActive = [...activeStates].sort(compareActivityByPriority);
  const recentTerminalStates = input.activeStates.filter((state) =>
    isRecentTerminalState(state, input.nowMs),
  );
  const displayedStates = [...sortedActive, ...recentTerminalStates]
    .sort(compareActivityByPriority)
    .slice(0, MAX_ACTIVITY_ROWS);
  // Keep one in-flight row when agents are active so clients retain active status and staleness timers.
  if (!displayedStates.some((state) => !isTerminalPhase(state))) {
    displayedStates[displayedStates.length - 1] = sortedActive[0]!;
  }
  const updatedAt = [...activeStates, ...recentTerminalStates].reduce((latest, state) =>
    updatedAtMs(state.updatedAt) > updatedAtMs(latest.updatedAt) ? state : latest,
  ).updatedAt;
  return sanitizeAggregate({
    title: "R5 Code",
    subtitle: "Agent work in progress",
    activeCount: activeStates.length,
    updatedAt,
    activities: displayedStates.map(aggregateRowForState),
  });
}

function rowKey(row: Pick<AgentActivityAggregateRow, "environmentId" | "threadId">): string {
  return JSON.stringify([row.environmentId, row.threadId]);
}

function isAttentionPhase(phase: string): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function isFreshTerminalNotification(updatedAt: string, nowMs: number): boolean {
  const ts = Date.parse(updatedAt);
  return !Number.isNaN(ts) && nowMs - ts <= TERMINAL_NOTIFICATION_FRESHNESS_MS;
}

function alertAllowedForPhase(
  preferences: AgentAwarenessPreferences | null,
  phase: string,
): boolean {
  if (preferences === null) return true;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

export function shouldAlertForActivity(input: {
  readonly phase: AgentAwarenessPhase;
  readonly updatedAt: string;
  readonly preferences: AgentAwarenessPreferences | null;
  readonly nowMs: number;
}): boolean {
  return (
    input.preferences?.notificationsEnabled === true &&
    alertAllowedForPhase(input.preferences, input.phase) &&
    ((input.phase !== "completed" && input.phase !== "failed") ||
      isFreshTerminalNotification(input.updatedAt, input.nowMs))
  );
}

export function notificationForActivity(row: AgentActivityAggregateRow): ApnsNotificationPayload {
  const activity = sanitizeRow(row);
  return {
    title: truncateText(activity.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(`${activity.status}: ${activity.projectTitle}`, MAX_SUMMARY_TEXT_LENGTH),
    environmentId: activity.environmentId,
    threadId: activity.threadId,
    deepLink: sanitizeDeepLink(activity.deepLink),
    phase: activity.phase,
    updatedAt: activity.updatedAt,
  };
}

export function rowPhasesChanged(
  previousAggregate: AgentActivityAggregateState,
  nextAggregate: AgentActivityAggregateState,
): boolean {
  if (previousAggregate.activities.length !== nextAggregate.activities.length) return true;
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return nextAggregate.activities.some((row) => previousPhases.get(rowKey(row)) !== row.phase);
}

export function attentionTransitionRows(input: {
  readonly previousAggregate: Pick<AgentActivityAggregateState, "activities"> | null;
  readonly nextAggregate: AgentActivityAggregateState;
  readonly preferences: AgentAwarenessPreferences | null;
}): ReadonlyArray<AgentActivityAggregateRow> {
  if (input.previousAggregate === null) return [];
  const previouslyAttention = new Set(
    input.previousAggregate.activities.filter((row) => isAttentionPhase(row.phase)).map(rowKey),
  );
  return input.nextAggregate.activities.filter(
    (row) =>
      isAttentionPhase(row.phase) &&
      !previouslyAttention.has(rowKey(row)) &&
      alertAllowedForPhase(input.preferences, row.phase),
  );
}

export function terminalTransitionRows(input: {
  readonly previousAggregate: Pick<AgentActivityAggregateState, "activities"> | null;
  readonly nextAggregate: AgentActivityAggregateState;
  readonly preferences: AgentAwarenessPreferences | null;
  readonly nowMs: number;
}): ReadonlyArray<AgentActivityAggregateRow> {
  if (input.previousAggregate === null) return [];
  const previousPhases = new Map(
    input.previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return input.nextAggregate.activities.filter((row) => {
    if (row.phase !== "completed" && row.phase !== "failed") return false;
    const prev = previousPhases.get(rowKey(row));
    return (
      prev !== "completed" &&
      prev !== "failed" &&
      alertAllowedForPhase(input.preferences, row.phase) &&
      isFreshTerminalNotification(row.updatedAt, input.nowMs)
    );
  });
}

export function alertForActivityRows(
  rows: ReadonlyArray<AgentActivityAggregateRow>,
): AgentActivityAlert | null {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) {
    return { title: first.threadTitle, body: `${first.status}: ${first.projectTitle}` };
  }
  return {
    title: `${rows.length} agents ${isAttentionPhase(first.phase) ? "need attention" : "finished"}`,
    body: rows.map((row) => row.threadTitle).join(", "),
  };
}

export function shouldUpdateLiveActivity(input: {
  readonly previousAggregate: AgentActivityAggregateState | null;
  readonly nextAggregate: AgentActivityAggregateState;
  readonly lastDeliveryAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  if (!input.previousAggregate) return true;
  if (JSON.stringify(input.previousAggregate) === JSON.stringify(input.nextAggregate)) return false;
  if (input.previousAggregate.activeCount !== input.nextAggregate.activeCount) return true;
  if (input.nextAggregate.activities.some((row) => isAttentionPhase(row.phase))) return true;
  if (rowPhasesChanged(input.previousAggregate, input.nextAggregate)) return true;
  return (
    input.lastDeliveryAtMs === null ||
    input.nowMs - input.lastDeliveryAtMs >= MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS
  );
}

export function androidActivityData(aggregate: AgentActivityAggregateState | null) {
  const rows = [...(aggregate?.activities ?? [])].sort(compareActivityByPriority);
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((row) => activityPhasePriority(row.phase) === 0).length;
  const failed = rows.some((row) => row.phase === "failed");
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  const lines = rows.map((row) =>
    [row.status, clean(row.threadTitle), clean(row.projectTitle)].join("\t"),
  );
  const hero = rows[0];
  const activityPhase =
    activeCount > 0 && attentionCount === 0 && !failed
      ? (rows.find((row) => row.phase === "running" || row.phase === "starting")?.phase ??
        "running")
      : (hero?.phase ?? "");
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : failed
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAt = aggregate ? aggregateExpiresAt(aggregate) : 0;
  return {
    active: String(activeCount > 0),
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: activityPhase,
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    ...Object.fromEntries(lines.map((line, index) => [`activity_line_${index}`, line])),
    activity_path: rows[0]?.deepLink ?? "/",
    activity_expires_at: String(expiresAt),
  };
}

export function androidAlertForState(
  state: AgentActivityState,
  preferences: AgentAwarenessPreferences,
  nowMs: number,
) {
  if (!shouldAlertForActivity({ ...state, preferences, nowMs })) return null;
  const notification = notificationForActivity({ ...state, status: statusForPhase(state.phase) });
  return {
    alert_id: JSON.stringify([state.environmentId, state.threadId, state.phase, state.updatedAt]),
    alert_group: JSON.stringify([state.environmentId, state.threadId]),
    alert_title: notification.title,
    alert_body: notification.body,
    alert_path: notification.deepLink,
  };
}

export function androidAlertForAggregate(input: {
  readonly previousAggregate: Pick<AgentActivityAggregateState, "activities">;
  readonly nextAggregate: AgentActivityAggregateState;
  readonly preferences: AgentAwarenessPreferences;
  readonly nowMs: number;
}) {
  if (!input.preferences.notificationsEnabled) return null;
  const attention = attentionTransitionRows(input);
  const activities = attention.length > 0 ? attention : terminalTransitionRows(input);
  const first = activities[0];
  const alert = alertForActivityRows(activities);
  if (!first || !alert) return null;
  if (activities.length === 1) {
    const notification = notificationForActivity(first);
    return {
      alert_id: JSON.stringify([first.environmentId, first.threadId, first.phase, first.updatedAt]),
      alert_group: JSON.stringify([first.environmentId, first.threadId]),
      alert_title: notification.title,
      alert_body: notification.body,
      alert_path: notification.deepLink,
    };
  }
  return {
    alert_id: JSON.stringify(
      activities
        .map((row) => [row.environmentId, row.threadId, row.phase, row.updatedAt])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ),
    alert_title: alert.title,
    alert_body: alert.body,
    alert_path: "/",
  };
}

export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (encoder.encode(JSON.stringify(data)).length > 3800) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const characters = Array.from(parts[part]!);
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "…";
    data[key] = parts.join("\t");
  }
  return data;
}
