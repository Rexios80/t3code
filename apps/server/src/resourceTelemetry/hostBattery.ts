import * as NodeModule from "node:module";

import type { HostBatterySnapshot, HostBatteryState } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { NativeModulePath } from "./windowsFixedDrives.ts";

const MAX_PLAUSIBLE_REMAINING_MINUTES = 7 * 24 * 60;
const LINUX_POWER_SUPPLY_ROOT = "/sys/class/power_supply";
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const clampPercent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

const normalizeMinutes = (minutes: number | null): number | null => {
  if (minutes === null || !Number.isFinite(minutes)) return null;
  const rounded = Math.round(minutes);
  return rounded > 0 && rounded <= MAX_PLAUSIBLE_REMAINING_MINUTES ? rounded : null;
};

function combineBatteryStates(states: ReadonlyArray<HostBatteryState>): HostBatteryState {
  if (states.includes("charging")) return "charging";
  if (states.includes("discharging")) return "discharging";
  if (states.length > 0 && states.every((state) => state === "full")) return "full";
  if (states.includes("not-charging")) return "not-charging";
  return "unknown";
}

function parseDarwinPmsetBattery(output: string): HostBatterySnapshot | null {
  if (!output.trim()) return null;
  const onAcPower = /Now drawing from 'AC Power'/i.test(output);
  const percents: Array<number> = [];
  const states: Array<HostBatteryState> = [];
  let remainingMinutes: number | null = null;

  for (const line of output.split(/\r?\n/)) {
    if (!/InternalBattery/i.test(line)) continue;
    if (/present:\s*false/i.test(line)) continue;
    const percentMatch = /(\d+)%/.exec(line);
    if (!percentMatch) continue;
    percents.push(clampPercent(Number(percentMatch[1])));

    const lower = line.toLowerCase();
    let state: HostBatteryState = "unknown";
    if (lower.includes("not charging")) {
      state = "not-charging";
    } else if (lower.includes("discharging")) {
      state = "discharging";
    } else if (/\bcharged\b/.test(lower)) {
      state = "full";
    } else if (lower.includes("charging") || lower.includes("finishing charge")) {
      state = "charging";
    }
    states.push(state);

    if (remainingMinutes === null && (state === "discharging" || state === "charging")) {
      const timeMatch = /(\d+):(\d+)\s+remaining/i.exec(line);
      if (timeMatch) {
        remainingMinutes = normalizeMinutes(Number(timeMatch[1]) * 60 + Number(timeMatch[2]));
      }
    }
  }

  if (percents.length === 0) return null;
  const percent = clampPercent(percents.reduce((sum, value) => sum + value, 0) / percents.length);
  const state = combineBatteryStates(states);
  return {
    percent,
    onAcPower,
    state,
    ...(remainingMinutes === null ? {} : { timeRemainingMinutes: remainingMinutes }),
  };
}

interface KoffiLike {
  readonly load: (library: string) => {
    readonly func: (
      ...args: ReadonlyArray<unknown>
    ) => (...callArgs: ReadonlyArray<unknown>) => unknown;
  };
  readonly out: (type: unknown) => unknown;
  readonly pointer: (type: unknown) => unknown;
}

const darwinBindingsCache = new Map<string, (() => HostBatterySnapshot | null) | null>();

function getDarwinBatteryReader(
  koffiModulePath: string,
): (() => HostBatterySnapshot | null) | null {
  if (darwinBindingsCache.has(koffiModulePath)) {
    return darwinBindingsCache.get(koffiModulePath) ?? null;
  }
  try {
    const koffi = requireForKoffi(koffiModulePath) as KoffiLike;
    const iokit = koffi.load("/System/Library/Frameworks/IOKit.framework/IOKit");
    const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");

    const IOPSCopyPowerSourcesInfo = iokit.func("void *IOPSCopyPowerSourcesInfo(void)");
    const IOPSCopyPowerSourcesList = iokit.func("void *IOPSCopyPowerSourcesList(void *)");
    const IOPSGetPowerSourceDescription = iokit.func(
      "void *IOPSGetPowerSourceDescription(void *, void *)",
    );

    const CFArrayGetCount = cf.func("int64 CFArrayGetCount(void *)");
    const CFArrayGetValueAtIndex = cf.func("void *CFArrayGetValueAtIndex(void *, int64)");
    const CFDictionaryGetValue = cf.func("void *CFDictionaryGetValue(void *, void *)");
    const CFStringCreateWithCString = cf.func(
      "void *CFStringCreateWithCString(void *, const char *, uint32)",
    );
    const CFStringGetCString = cf.func("bool CFStringGetCString(void *, char *, int64, uint32)");
    const CFNumberGetValue = cf.func("bool CFNumberGetValue(void *, int64, void *)");
    const CFBooleanGetValue = cf.func("bool CFBooleanGetValue(void *)");
    const CFGetTypeID = cf.func("uint64 CFGetTypeID(void *)");
    const CFStringGetTypeID = cf.func("uint64 CFStringGetTypeID(void)");
    const CFNumberGetTypeID = cf.func("uint64 CFNumberGetTypeID(void)");
    const CFBooleanGetTypeID = cf.func("uint64 CFBooleanGetTypeID(void)");
    const CFRelease = cf.func("void CFRelease(void *)");

    const kCFStringEncodingUTF8 = 0x08000100;
    const kCFNumberSInt32Type = 3;
    const stringTypeId = CFStringGetTypeID();
    const numberTypeId = CFNumberGetTypeID();
    const booleanTypeId = CFBooleanGetTypeID();

    const keys = {
      type: CFStringCreateWithCString(null, "Type", kCFStringEncodingUTF8),
      isPresent: CFStringCreateWithCString(null, "Is Present", kCFStringEncodingUTF8),
      currentCapacity: CFStringCreateWithCString(null, "Current Capacity", kCFStringEncodingUTF8),
      maxCapacity: CFStringCreateWithCString(null, "Max Capacity", kCFStringEncodingUTF8),
      powerSourceState: CFStringCreateWithCString(
        null,
        "Power Source State",
        kCFStringEncodingUTF8,
      ),
      isCharging: CFStringCreateWithCString(null, "Is Charging", kCFStringEncodingUTF8),
      isCharged: CFStringCreateWithCString(null, "Is Charged", kCFStringEncodingUTF8),
      timeToEmpty: CFStringCreateWithCString(null, "Time to Empty", kCFStringEncodingUTF8),
      timeToFullCharge: CFStringCreateWithCString(
        null,
        "Time to Full Charge",
        kCFStringEncodingUTF8,
      ),
    };

    const strBuf = Buffer.alloc(256);
    const intBuf = Buffer.alloc(4);

    const readString = (dict: unknown, key: unknown): string | null => {
      const ref = CFDictionaryGetValue(dict, key);
      if (!ref || CFGetTypeID(ref) !== stringTypeId) return null;
      strBuf.fill(0);
      if (!CFStringGetCString(ref, strBuf, strBuf.length, kCFStringEncodingUTF8)) return null;
      const nul = strBuf.indexOf(0);
      return strBuf.toString("utf8", 0, nul === -1 ? strBuf.length : nul);
    };

    const readNumber = (dict: unknown, key: unknown): number | null => {
      const ref = CFDictionaryGetValue(dict, key);
      if (!ref || CFGetTypeID(ref) !== numberTypeId) return null;
      intBuf.fill(0);
      if (!CFNumberGetValue(ref, kCFNumberSInt32Type, intBuf)) return null;
      return intBuf.readInt32LE(0);
    };

    const readBoolean = (dict: unknown, key: unknown): boolean | null => {
      const ref = CFDictionaryGetValue(dict, key);
      if (!ref || CFGetTypeID(ref) !== booleanTypeId) return null;
      return Boolean(CFBooleanGetValue(ref));
    };

    const reader = (): HostBatterySnapshot | null => {
      let blob: unknown = null;
      let list: unknown = null;
      try {
        blob = IOPSCopyPowerSourcesInfo();
        if (!blob) return null;
        list = IOPSCopyPowerSourcesList(blob);
        if (!list) return null;

        const count = Number(CFArrayGetCount(list));
        const percents: Array<number> = [];
        const states: Array<HostBatteryState> = [];
        let onAcPower = false;
        let sawAcPower = false;
        let remainingMinutes: number | null = null;

        for (let index = 0; index < count; index++) {
          const ps = CFArrayGetValueAtIndex(list, index);
          if (!ps) continue;
          const desc = IOPSGetPowerSourceDescription(blob, ps);
          if (!desc) continue;
          if (readString(desc, keys.type) !== "InternalBattery") continue;
          if (readBoolean(desc, keys.isPresent) === false) continue;

          const current = readNumber(desc, keys.currentCapacity);
          const max = readNumber(desc, keys.maxCapacity);
          if (current === null) continue;
          const percent =
            max !== null && max > 0 ? clampPercent((current / max) * 100) : clampPercent(current);
          percents.push(percent);

          const sourceState = readString(desc, keys.powerSourceState);
          const ac = sourceState === "AC Power";
          if (sourceState !== null) {
            sawAcPower = true;
            if (ac) onAcPower = true;
          }
          const isCharging = readBoolean(desc, keys.isCharging) === true;
          const isCharged = readBoolean(desc, keys.isCharged) === true;
          let state: HostBatteryState = "unknown";
          if (isCharging) {
            state = "charging";
          } else if (isCharged || (ac && percent >= 100)) {
            state = "full";
          } else if (ac) {
            state = "not-charging";
          } else if (sourceState === "Battery Power") {
            state = "discharging";
          }
          states.push(state);

          if (remainingMinutes === null) {
            const minutes =
              state === "charging"
                ? readNumber(desc, keys.timeToFullCharge)
                : state === "discharging"
                  ? readNumber(desc, keys.timeToEmpty)
                  : null;
            remainingMinutes = normalizeMinutes(minutes);
          }
        }

        if (percents.length === 0) return null;
        const percent = clampPercent(
          percents.reduce((sum, value) => sum + value, 0) / percents.length,
        );
        const state = combineBatteryStates(states);
        return {
          percent,
          onAcPower: sawAcPower ? onAcPower : state !== "discharging",
          state,
          ...(remainingMinutes === null ? {} : { timeRemainingMinutes: remainingMinutes }),
        };
      } finally {
        if (list) CFRelease(list);
        if (blob) CFRelease(blob);
      }
    };

    darwinBindingsCache.set(koffiModulePath, reader);
    return reader;
  } catch {
    darwinBindingsCache.set(koffiModulePath, null);
    return null;
  }
}

const windowsBindingsCache = new Map<string, (() => HostBatterySnapshot | null) | null>();

function getWindowsBatteryReader(
  koffiModulePath: string,
): (() => HostBatterySnapshot | null) | null {
  if (windowsBindingsCache.has(koffiModulePath)) {
    return windowsBindingsCache.get(koffiModulePath) ?? null;
  }
  try {
    const koffi = requireForKoffi(koffiModulePath) as KoffiLike;
    const kernel32 = koffi.load("kernel32.dll");
    const GetSystemPowerStatus = kernel32.func("__stdcall", "GetSystemPowerStatus", "int", [
      koffi.out(koffi.pointer("uint8")),
    ]);
    const buf = Buffer.alloc(12);

    const reader = (): HostBatterySnapshot | null => {
      buf.fill(0);
      const ok = GetSystemPowerStatus(buf);
      if (!ok) return null;
      const acLineStatus = buf.readUInt8(0);
      const batteryFlag = buf.readUInt8(1);
      const batteryLifePercent = buf.readUInt8(2);
      const batteryLifeTimeSeconds = buf.readUInt32LE(4);
      // 0x80 = no system battery; 255 = unknown battery percentage.
      if ((batteryFlag & 0x80) !== 0 || batteryLifePercent === 255) return null;

      const percent = clampPercent(batteryLifePercent);
      const onAcPower = acLineStatus === 1;
      let state: HostBatteryState = "unknown";
      if ((batteryFlag & 0x08) !== 0) {
        state = "charging";
      } else if (onAcPower && percent >= 100) {
        state = "full";
      } else if (onAcPower) {
        state = "not-charging";
      } else if (acLineStatus === 0) {
        state = "discharging";
      }
      const timeRemainingMinutes =
        state === "discharging" && batteryLifeTimeSeconds !== 0xffffffff
          ? normalizeMinutes(batteryLifeTimeSeconds / 60)
          : null;

      return {
        percent,
        onAcPower,
        state,
        ...(timeRemainingMinutes === null ? {} : { timeRemainingMinutes }),
      };
    };

    windowsBindingsCache.set(koffiModulePath, reader);
    return reader;
  } catch {
    windowsBindingsCache.set(koffiModulePath, null);
    return null;
  }
}

const readDarwinBatteryNative = Effect.fnUntraced(function* () {
  const koffiModulePath = yield* NativeModulePath;
  if (koffiModulePath === null) return Option.none<HostBatterySnapshot | null>();
  return yield* Effect.sync(() => {
    const reader = getDarwinBatteryReader(koffiModulePath);
    if (reader === null) return Option.none<HostBatterySnapshot | null>();
    try {
      return Option.some(reader());
    } catch {
      return Option.none<HostBatterySnapshot | null>();
    }
  });
});

const readWindowsBatteryNative = Effect.fnUntraced(function* () {
  const koffiModulePath = yield* NativeModulePath;
  if (koffiModulePath === null) return null;
  return yield* Effect.sync(() => {
    const reader = getWindowsBatteryReader(koffiModulePath);
    if (reader === null) return null;
    try {
      return reader();
    } catch {
      return null;
    }
  });
});

const parseNumberOrNull = (text: string): number | null => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
};

function parseLinuxBatteryStatus(status: string): HostBatteryState {
  switch (status.trim().toLowerCase()) {
    case "charging":
      return "charging";
    case "discharging":
      return "discharging";
    case "full":
      return "full";
    case "not charging":
      return "not-charging";
    default:
      return "unknown";
  }
}

const readLinuxBattery = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const entries = yield* fs
    .readDirectory(LINUX_POWER_SUPPLY_ROOT)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  if (entries.length === 0) return null;

  const readField = (entry: string, field: string) =>
    fs
      .readFileString(`${LINUX_POWER_SUPPLY_ROOT}/${entry}/${field}`)
      .pipe(Effect.orElseSucceed(() => ""));

  let sawMains = false;
  let acOnline = false;
  const batteries: Array<{
    readonly percent: number;
    readonly weight: number;
    readonly state: HostBatteryState;
    readonly remainingMinutes: number | null;
  }> = [];

  for (const entry of entries) {
    const scope = (yield* readField(entry, "scope")).trim().toLowerCase();
    // Skip peripheral batteries (wireless mice, keyboards, headsets) whose scope is "Device".
    if (scope && scope !== "system") continue;

    const type = (yield* readField(entry, "type")).trim();
    if (type === "Mains" || type === "USB" || type === "USB_PD") {
      const online = (yield* readField(entry, "online")).trim();
      if (online === "1") {
        sawMains = true;
        acOnline = true;
      } else if (online === "0") {
        sawMains = true;
      }
      continue;
    }

    if (type !== "Battery") continue;
    const present = (yield* readField(entry, "present")).trim();
    if (present === "0") continue;

    const [
      capacityRaw,
      statusRaw,
      energyNowRaw,
      energyFullRaw,
      powerNowRaw,
      chargeNowRaw,
      chargeFullRaw,
      currentNowRaw,
    ] = yield* Effect.all(
      [
        readField(entry, "capacity"),
        readField(entry, "status"),
        readField(entry, "energy_now"),
        readField(entry, "energy_full"),
        readField(entry, "power_now"),
        readField(entry, "charge_now"),
        readField(entry, "charge_full"),
        readField(entry, "current_now"),
      ],
      { concurrency: "unbounded" },
    );

    const energyNow = parseNumberOrNull(energyNowRaw);
    const energyFull = parseNumberOrNull(energyFullRaw);
    const powerNow = parseNumberOrNull(powerNowRaw);
    const chargeNow = parseNumberOrNull(chargeNowRaw);
    const chargeFull = parseNumberOrNull(chargeFullRaw);
    const currentNow = parseNumberOrNull(currentNowRaw);

    let percent = parseNumberOrNull(capacityRaw);
    if (percent === null && energyNow !== null && energyFull !== null && energyFull > 0) {
      percent = (energyNow / energyFull) * 100;
    } else if (percent === null && chargeNow !== null && chargeFull !== null && chargeFull > 0) {
      percent = (chargeNow / chargeFull) * 100;
    }
    if (percent === null) continue;

    const state = parseLinuxBatteryStatus(statusRaw);
    let remainingMinutes: number | null = null;
    if (state === "discharging") {
      if (energyNow !== null && powerNow !== null && powerNow > 0) {
        remainingMinutes = normalizeMinutes((energyNow / powerNow) * 60);
      } else if (chargeNow !== null && currentNow !== null && currentNow > 0) {
        remainingMinutes = normalizeMinutes((chargeNow / currentNow) * 60);
      }
    } else if (state === "charging") {
      if (
        energyNow !== null &&
        energyFull !== null &&
        energyFull > energyNow &&
        powerNow !== null &&
        powerNow > 0
      ) {
        remainingMinutes = normalizeMinutes(((energyFull - energyNow) / powerNow) * 60);
      } else if (
        chargeNow !== null &&
        chargeFull !== null &&
        chargeFull > chargeNow &&
        currentNow !== null &&
        currentNow > 0
      ) {
        remainingMinutes = normalizeMinutes(((chargeFull - chargeNow) / currentNow) * 60);
      }
    }

    const weight =
      energyFull !== null && energyFull > 0
        ? energyFull
        : chargeFull !== null && chargeFull > 0
          ? chargeFull
          : 1;
    batteries.push({
      percent: clampPercent(percent),
      weight,
      state,
      remainingMinutes,
    });
  }

  if (batteries.length === 0) return null;
  const totalWeight = batteries.reduce((sum, battery) => sum + battery.weight, 0);
  const percent = clampPercent(
    batteries.reduce((sum, battery) => sum + battery.percent * battery.weight, 0) /
      Math.max(1, totalWeight),
  );
  const state = combineBatteryStates(batteries.map((battery) => battery.state));
  const onAcPower = acOnline ? true : sawMains ? false : state !== "discharging";
  const knownRemaining = batteries.flatMap((battery) =>
    battery.remainingMinutes === null ? [] : [battery.remainingMinutes],
  );
  const timeRemainingMinutes =
    knownRemaining.length > 0 && (state === "discharging" || state === "charging")
      ? normalizeMinutes(knownRemaining.reduce((sum, minutes) => sum + minutes, 0))
      : null;

  return {
    percent,
    onAcPower,
    state,
    ...(timeRemainingMinutes === null ? {} : { timeRemainingMinutes }),
  };
});

/** Reads the host machine's system battery status across macOS, Linux, and Windows. */
export const readHostBattery = Effect.fn("resourceTelemetry.readHostBattery")(function* (options?: {
  readonly allowSubprocess?: boolean;
}) {
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    return yield* readLinuxBattery(fs);
  }
  if (platform === "darwin") {
    const nativeResult = yield* readDarwinBatteryNative();
    if (Option.isSome(nativeResult)) return nativeResult.value;
    if (options?.allowSubprocess !== true) return null;

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner
      .string(
        ChildProcess.make("/usr/bin/pmset", ["-g", "batt"], { stdin: "ignore", stderr: "ignore" }),
      )
      .pipe(
        Effect.timeout("1 second"),
        Effect.orElseSucceed(() => ""),
      );
    return parseDarwinPmsetBattery(output);
  }
  if (platform === "win32") {
    return yield* readWindowsBatteryNative();
  }
  return null;
});
