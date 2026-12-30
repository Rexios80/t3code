import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, foregroundReturnsAtom } from "../../state/threads";
import { dismissAndroidThreadAlert, getActiveAndroidAlertGroups } from "./androidNotifications";
import { extractAgentNotificationThreadRef, isThreadAlertHandled } from "./notificationPayload";

function parseAlertGroup(
  group: string,
): { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null {
  try {
    const parsed: unknown = JSON.parse(group);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return {
        environmentId: parsed[0] as EnvironmentId,
        threadId: parsed[1] as ThreadId,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function liveThreadsForEnvironment(environmentId: EnvironmentId): {
  readonly byId: Map<ThreadId, OrchestrationV2ThreadShell>;
  readonly pendingSubagentRequests: ReadonlyMap<ThreadId, unknown>;
} | null {
  const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  if (shell.status !== "live" || Option.isNone(shell.snapshot)) {
    return null;
  }
  return {
    byId: new Map(shell.snapshot.value.threads.map((thread) => [thread.id, thread])),
    pendingSubagentRequests: appAtomRegistry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    ),
  };
}

/**
 * Reconciles delivered push notifications against live thread shells when the app connects or
 * returns to the foreground, clearing anything handled on another device even if a background
 * silent push was throttled or missed while offline.
 */
export function installDeliveredNotificationReconciliation(): () => void {
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return () => {};
  }

  let disposed = false;
  let mayHaveIosNotifications = Platform.OS === "ios";
  let reconcileInFlight = false;
  let reconcileQueued = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const environmentUnsubs = new Map<EnvironmentId, () => void>();

  const reconcileAndroid = () => {
    const activeGroups = getActiveAndroidAlertGroups();
    if (activeGroups.length === 0) return;
    const liveCache = new Map<EnvironmentId, ReturnType<typeof liveThreadsForEnvironment>>();
    for (const group of activeGroups) {
      const ref = parseAlertGroup(group);
      if (ref === null) continue;
      let live = liveCache.get(ref.environmentId);
      if (live === undefined) {
        live = liveThreadsForEnvironment(ref.environmentId);
        liveCache.set(ref.environmentId, live);
      }
      if (live === null) continue;
      if (
        isThreadAlertHandled({
          thread: live.byId.get(ref.threadId),
          hasPendingSubagentRequest: live.pendingSubagentRequests.has(ref.threadId),
        })
      ) {
        dismissAndroidThreadAlert(ref.environmentId, ref.threadId);
      }
    }
  };

  const reconcileIos = async () => {
    if (!mayHaveIosNotifications) return;
    let presented: ReadonlyArray<Notifications.Notification>;
    try {
      presented = await Notifications.getPresentedNotificationsAsync();
    } catch {
      return;
    }
    if (disposed) return;
    let remainingAgentNotifications = 0;
    const liveCache = new Map<EnvironmentId, ReturnType<typeof liveThreadsForEnvironment>>();
    const dismissIds: Array<string> = [];
    for (const notification of presented) {
      const ref = extractAgentNotificationThreadRef(notification);
      if (ref === null) continue;
      const environmentId = ref.environmentId as EnvironmentId;
      const threadId = ref.threadId as ThreadId;
      let live = liveCache.get(environmentId);
      if (live === undefined) {
        live = liveThreadsForEnvironment(environmentId);
        liveCache.set(environmentId, live);
      }
      if (live === null) {
        remainingAgentNotifications += 1;
        continue;
      }
      const deliveredAtMs =
        typeof notification.date === "number" && Number.isFinite(notification.date)
          ? notification.date < 1_000_000_000_000
            ? notification.date * 1_000
            : notification.date
          : null;
      if (
        isThreadAlertHandled({
          thread: live.byId.get(threadId),
          hasPendingSubagentRequest: live.pendingSubagentRequests.has(threadId),
          deliveredAtMs,
        })
      ) {
        dismissIds.push(notification.request.identifier);
      } else {
        remainingAgentNotifications += 1;
      }
    }
    if (dismissIds.length > 0) {
      await Promise.all(
        dismissIds.map((id) => Notifications.dismissNotificationAsync(id).catch(() => undefined)),
      );
    }
    if (remainingAgentNotifications === 0) {
      mayHaveIosNotifications = false;
    }
  };

  const runReconcile = () => {
    if (disposed) return;
    if (Platform.OS === "android") {
      reconcileAndroid();
      return;
    }
    if (!mayHaveIosNotifications) return;
    if (reconcileInFlight) {
      reconcileQueued = true;
      return;
    }
    reconcileInFlight = true;
    void reconcileIos().finally(() => {
      reconcileInFlight = false;
      if (reconcileQueued && !disposed) {
        reconcileQueued = false;
        runReconcile();
      }
    });
  };

  const scheduleReconcile = () => {
    if (disposed || debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runReconcile();
    }, 250);
  };

  const syncEnvironments = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    const active = new Set(environmentIds);
    for (const [environmentId, unsub] of environmentUnsubs) {
      if (active.has(environmentId)) continue;
      unsub();
      environmentUnsubs.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (environmentUnsubs.has(environmentId)) continue;
      const unsubShell = appAtomRegistry.subscribe(
        environmentShell.stateValueAtom(environmentId),
        (shell) => {
          if (shell.status === "live") {
            scheduleReconcile();
          }
        },
        { immediate: true },
      );
      const unsubRequests = appAtomRegistry.subscribe(
        environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
        () => scheduleReconcile(),
      );
      environmentUnsubs.set(environmentId, () => {
        unsubShell();
        unsubRequests();
      });
    }
  };

  const unsubConnected = appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, syncEnvironments, {
    immediate: true,
  });
  const unsubForeground = appAtomRegistry.subscribe(foregroundReturnsAtom, () => {
    if (Platform.OS === "ios") {
      mayHaveIosNotifications = true;
    }
    scheduleReconcile();
  });
  const notificationSubscription =
    Platform.OS === "ios"
      ? Notifications.addNotificationReceivedListener(() => {
          mayHaveIosNotifications = true;
        })
      : null;

  return () => {
    disposed = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    unsubConnected();
    unsubForeground();
    notificationSubscription?.remove();
    for (const unsub of environmentUnsubs.values()) {
      unsub();
    }
    environmentUnsubs.clear();
  };
}
