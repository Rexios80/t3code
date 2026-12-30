import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { parseActiveThreadPath } from "../keyboard/hardwareKeyboardCommands";

function dataFromNotificationOrResponse(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const maybeResponse = value as { readonly notification?: unknown; readonly request?: unknown };
  const notification =
    typeof maybeResponse.notification === "object" && maybeResponse.notification !== null
      ? maybeResponse.notification
      : value;
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

/** Encoded like the links in alerts; navigation paths leave characters such as `:` plain. */
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const thread = parseActiveThreadPath(pathname);
  return thread && encodeThreadDeepLink(thread);
}

export function parseThreadDeepLink(
  value: string,
): { readonly environmentId: string; readonly threadId: string } | null {
  const normalized = normalizeThreadDeepLink(value);
  if (normalized === null) {
    return null;
  }
  const parts = normalized.split("/");
  try {
    const environmentId = decodeURIComponent(parts[2] ?? "");
    const threadId = decodeURIComponent(parts[3] ?? "");
    return environmentId.length > 0 && threadId.length > 0 ? { environmentId, threadId } : null;
  } catch {
    return null;
  }
}

export function extractAgentNotificationThreadRef(
  notificationOrResponse: unknown,
): { readonly environmentId: string; readonly threadId: string } | null {
  const data = dataFromNotificationOrResponse(notificationOrResponse);
  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (
    typeof environmentId === "string" &&
    environmentId.length > 0 &&
    typeof threadId === "string" &&
    threadId.length > 0
  ) {
    return { environmentId, threadId };
  }
  const deepLink = data?.deepLink;
  return typeof deepLink === "string" ? parseThreadDeepLink(deepLink) : null;
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationOrResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}

export function isThreadAlertHandled(input: {
  readonly thread:
    | Pick<
        OrchestrationV2ThreadShell,
        | "archivedAt"
        | "pendingRuntimeRequest"
        | "pendingBackgroundTasks"
        | "activityRunStatus"
        | "status"
        | "settledOverride"
        | "lastVisitedAt"
        | "latestRunCompletedAt"
        | "latestRunBackgroundWake"
        | "updatedAt"
      >
    | undefined;
  readonly hasPendingSubagentRequest: boolean;
  readonly deliveredAtMs?: number | null;
}): boolean {
  const { thread } = input;
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const hasOwnWait =
    (thread.pendingRuntimeRequest !== null &&
      thread.pendingRuntimeRequest.kind !== "auth_refresh") ||
    backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);
  if (hasOwnWait || input.hasPendingSubagentRequest) {
    return false;
  }
  const runStatus = thread.activityRunStatus ?? thread.status;
  const isTerminal =
    (runStatus === "completed" &&
      !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
      !monitorHoldsWakeCompletion(thread)) ||
    runStatus === "failed";
  if (!isTerminal) {
    return true;
  }
  if (thread.settledOverride === "settled") {
    return true;
  }
  if (thread.lastVisitedAt != null) {
    const visitedAtMs = DateTime.toEpochMillis(thread.lastVisitedAt);
    const finishedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
    if (
      visitedAtMs >= finishedAtMs ||
      (input.deliveredAtMs != null && visitedAtMs >= input.deliveredAtMs)
    ) {
      return true;
    }
  }
  return false;
}
