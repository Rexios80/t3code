import {
  hostBatteryPressureLevel,
  type HostBatterySnapshot,
  type HostPressure,
  type HostPressureLevel,
} from "@t3tools/contracts/resourceTelemetry";
import { msg, type Msg } from "gt-i18n";

type HostBatterySymbolName =
  | "battery.100percent.bolt"
  | "battery.100percent"
  | "battery.75percent"
  | "battery.50percent"
  | "battery.25percent"
  | "battery.0percent";

type MessageResolver = (message: string | Msg) => string;

export function hostBatterySymbolName(battery: HostBatterySnapshot): HostBatterySymbolName {
  if (battery.state === "charging") return "battery.100percent.bolt";
  if (battery.percent >= 88) return "battery.100percent";
  if (battery.percent >= 63) return "battery.75percent";
  if (battery.percent >= 38) return "battery.50percent";
  if (battery.percent >= 13) return "battery.25percent";
  return "battery.0percent";
}

export function hostBatteryLevel(
  battery: HostBatterySnapshot,
  pressure: HostPressure | undefined,
): HostPressureLevel {
  return pressure?.battery ?? hostBatteryPressureLevel(battery);
}

function formatHostBatteryMinutes(minutes: number, resolve: MessageResolver): string {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours > 0 && mins > 0) return resolve(msg`${{ hours }}h ${{ minutes: mins }}m`);
  if (hours > 0) return resolve(msg`${{ hours }}h`);
  return resolve(msg`${{ minutes: mins }}m`);
}

export function hostBatteryHeadline(
  battery: HostBatterySnapshot,
  resolve: MessageResolver,
): string {
  const remaining =
    battery.timeRemainingMinutes != null && battery.timeRemainingMinutes > 0
      ? formatHostBatteryMinutes(battery.timeRemainingMinutes, resolve)
      : null;

  switch (battery.state) {
    case "charging":
      return remaining !== null
        ? resolve(msg`Charging · ${{ time: remaining }} until full`)
        : resolve(msg("Charging"));
    case "full":
      return resolve(msg("Fully charged"));
    case "not-charging":
      return resolve(msg("Plugged in · Not charging"));
    case "discharging":
      return remaining !== null
        ? resolve(msg`On battery · ${{ time: remaining }} remaining`)
        : resolve(msg("On battery"));
    case "unknown":
      return battery.onAcPower ? resolve(msg("Plugged in")) : resolve(msg("On battery"));
  }
}

export function hostBatteryPowerSourceLabel(
  battery: HostBatterySnapshot,
  resolve: MessageResolver,
): string {
  return battery.onAcPower ? resolve(msg("External power")) : resolve(msg("Battery power"));
}

export function hostBatteryWarningMessage(
  battery: HostBatterySnapshot,
  level: HostPressureLevel,
  resolve: MessageResolver,
): string | null {
  if (level === "severe") {
    return resolve(msg("Plug in the machine so running agents are not interrupted."));
  }
  if (level === "elevated") {
    return resolve(msg`Running low on battery · ${{ percent: battery.percent }}%`);
  }
  return null;
}
