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
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAppForeground } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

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

function batteryToneClasses(level: HostPressureLevel) {
  if (level === "severe") {
    return {
      text: "text-danger-foreground",
      icon: "accent-danger-foreground",
      bar: "bg-danger-foreground",
    } as const;
  }
  if (level === "elevated") {
    return {
      text: "text-warning-foreground",
      icon: "accent-warning-foreground",
      bar: "bg-warning-foreground",
    } as const;
  }
  return {
    text: "text-foreground-muted",
    icon: "accent-foreground-muted",
    bar: "bg-primary",
  } as const;
}

export function EnvironmentBatteryBadge(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const state = useEnvironmentBattery(props.environmentId);
  if (state === null) return null;
  const { battery, level } = state;
  const tone = batteryToneClasses(level);
  const headline = hostBatteryHeadline(battery, m);
  return (
    <View
      accessible
      accessibilityLabel={`${battery.percent}%, ${headline}`}
      className="flex-row items-center gap-1"
    >
      <SymbolView
        name={hostBatterySymbolName(battery)}
        size={13}
        tintColorClassName={tone.icon}
        type="monochrome"
      />
      <Text className={cn("text-xs tabular-nums", tone.text)} numberOfLines={1}>
        {`${battery.percent}%`}
      </Text>
    </View>
  );
}

export function EnvironmentBatterySection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const state = useEnvironmentBattery(props.environmentId);
  if (state === null) return null;
  const { battery, level } = state;
  const tone = batteryToneClasses(level);
  const headline = hostBatteryHeadline(battery, m);
  const powerSource = hostBatteryPowerSourceLabel(battery, m);
  const warning = hostBatteryWarningMessage(battery, level, m);

  return (
    <SettingsSection title={gt`Battery`}>
      <View className="gap-2.5 p-4">
        <View className="flex-row items-center justify-between gap-3">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <SymbolView
              name={hostBatterySymbolName(battery)}
              size={18}
              tintColorClassName={level === "none" ? "accent-foreground" : tone.icon}
              type="monochrome"
            />
            <Text
              className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {headline}
            </Text>
          </View>
          <Text
            className={cn(
              "text-base font-t3-semibold tabular-nums",
              level === "none" ? "text-foreground" : tone.text,
            )}
          >
            {`${battery.percent}%`}
          </Text>
        </View>
        <View className="h-1.5 overflow-hidden rounded-full bg-subtle">
          <View
            className={cn("h-full rounded-full", tone.bar)}
            style={{ width: `${battery.percent}%` }}
          />
        </View>
        <Text className="text-sm text-foreground-muted">{powerSource}</Text>
        {warning ? <Text className={cn("text-sm", tone.text)}>{warning}</Text> : null}
      </View>
    </SettingsSection>
  );
}
