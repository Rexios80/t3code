import { useAtomValue } from "@effect/atom-react";
import {
  hostBatteryHeadline,
  hostBatteryLevel,
  hostBatteryPowerSourceLabel,
  hostBatterySymbolName,
  hostBatteryWarningMessage,
} from "@t3tools/client-runtime/host-battery";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostBatterySnapshot,
  HostPressure,
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(AsyncResult.initial<HostResourcesSnapshot>());

const selectHostBattery = (
  result: AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>,
): HostBatterySnapshot | null => AsyncResult.getOrElse(result, () => null)?.battery ?? null;

const selectHostBatteryPercent = (
  result: AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>,
): number | null => selectHostBattery(result)?.percent ?? null;

const selectHostPressure = (config: { readonly hostPressure?: HostPressure } | null) =>
  config?.hostPressure;

interface EnvironmentBatteryState {
  readonly battery: HostBatterySnapshot;
  readonly level: HostPressureLevel;
}

function useEnvironmentBatteryActive(environmentId: EnvironmentId): boolean {
  const foreground = useAppForeground();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  return foreground && canRead && connected;
}

export function useEnvironmentBatteryPercent(environmentId: EnvironmentId): number | null {
  const active = useEnvironmentBatteryActive(environmentId);
  return useAtomValue(
    active
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
    selectHostBatteryPercent,
  );
}

function useEnvironmentBattery(environmentId: EnvironmentId): EnvironmentBatteryState | null {
  const active = useEnvironmentBatteryActive(environmentId);
  const hostPressure = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    selectHostPressure,
  );
  const battery = useAtomValue(
    active
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
    selectHostBattery,
  );
  if (battery === null) return null;
  return {
    battery,
    level: hostBatteryLevel(battery, hostPressure),
  };
}

export function EnvironmentBatteryBadge(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const state = useEnvironmentBattery(props.environmentId);
  if (state === null) return null;
  const { battery, level } = state;
  const color =
    level === "severe"
      ? theme.danger
      : level === "elevated"
        ? theme.warningForeground
        : theme.secondary;

  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name={hostBatterySymbolName(battery)} size={13} color={color} />
      <Text fontSize={12} color={color} numberOfLines={1}>
        {`${battery.percent}%`}
      </Text>
    </View>
  );
}

export function EnvironmentBatterySection(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const m = useMessages();
  const state = useEnvironmentBattery(props.environmentId);
  if (state === null) return null;
  const { battery, level } = state;
  const headline = hostBatteryHeadline(battery, m);
  const powerSource = hostBatteryPowerSourceLabel(battery, m);
  const warning = hostBatteryWarningMessage(battery, level, m);
  const accentColor =
    level === "severe"
      ? theme.danger
      : level === "elevated"
        ? theme.warningForeground
        : theme.foreground;
  const barColor =
    level === "severe"
      ? theme.danger
      : level === "elevated"
        ? theme.warningForeground
        : theme.primary;

  return (
    <GroupedSection title={m(msg("Battery"))}>
      <View
        layout={{
          gap: 10,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 14,
          paddingBottom: 14,
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <View
            layout={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Icon name={hostBatterySymbolName(battery)} size={18} color={accentColor} />
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              layout={{ flex: 1, minWidth: 0 }}
            >
              {headline}
            </Text>
          </View>
          <Text fontSize={16} fontWeight="semibold" color={accentColor} numberOfLines={1}>
            {`${battery.percent}%`}
          </Text>
        </View>
        <View
          layout={{ height: 6, flexDirection: "row" }}
          style={{ background: theme.border, cornerRadius: 3 }}
        >
          <View
            layout={{ width: `${battery.percent}%`, height: 6 }}
            style={{ background: barColor, cornerRadius: 3 }}
          />
        </View>
        <Text fontSize={14} color={theme.secondary}>
          {powerSource}
        </Text>
        {warning === null ? null : (
          <Text fontSize={14} color={accentColor} numberOfLines={0}>
            {warning}
          </Text>
        )}
      </View>
    </GroupedSection>
  );
}
