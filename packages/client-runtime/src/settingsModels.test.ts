import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { scopedSettingsAreMixed } from "./scopedSettings.ts";
import {
  deriveSideChatProviderModelRows,
  describeModelSetting,
  type ModelSettingTarget,
  offersPickedModel,
  sideChatProviderPatchForDescriptorChange,
  sideChatProviderPatchForModelChange,
  sideChatProviderPatchForSameAsParentEffortChange,
  sideChatResetPatch,
  skipTargetsWithoutModel,
} from "./settingsModels.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const selection: ModelSelection = { instanceId: claude, model: "opus" };
const provider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  models: [{ slug: "opus", name: "Claude Opus", isCustom: false, capabilities: null }],
} as unknown as ServerProvider;

const target = (
  label: string,
  settings: Partial<ServerSettings> = {},
  providers: ModelSettingTarget["providers"] = [provider],
): ModelSettingTarget => ({
  environmentId: EnvironmentId.make(label),
  label,
  projectId: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  providers,
});

const skipped = (targets: ReadonlyArray<ModelSettingTarget>, model = "opus") =>
  skipTargetsWithoutModel(
    targets,
    offersPickedModel({ shown: targets[0]!, selection: { instanceId: claude, model } }),
  ).note;

describe("a model setting over several environments", () => {
  it("skips and names the ones that cannot run a picked model", () => {
    const off = target("Studio", {
      providerInstances: { [claude]: { driver: provider.driver, enabled: false } },
    });
    const hidden = target("Studio", {
      providerModelPreferences: { [claude]: { hiddenModels: ["opus"], modelOrder: [] } },
    });
    const custom = target("Studio", {
      providerInstances: {
        [claude]: { driver: provider.driver, config: { customModels: ["my-model"] } },
      },
    });

    expect(skipped([target("Laptop"), target("Studio")])).toBeNull();
    expect(skipped([target("Laptop"), target("Studio", {}, null)])).toBeNull();
    for (const other of [off, hidden, target("Studio", {}, [])]) {
      expect(skipped([target("Laptop"), other])).toContain("unavailable on Studio");
    }
    expect(skipped([custom, target("Laptop")], "my-model")).toContain("unavailable on Laptop");
  });

  it("shows one value only when they all have it", () => {
    const chosen = target("Laptop", { defaultModelSelection: selection });
    const describeDefault = (targets: ReadonlyArray<ModelSettingTarget>) =>
      describeModelSetting(targets, "defaultModelSelection");

    expect(describeDefault([target("Laptop"), target("Studio")])).toMatchObject({
      unset: true,
      value: "Automatic",
    });
    expect(describeDefault([chosen, target("Studio")])).toMatchObject({
      selection: null,
      unset: false,
      value: "Mixed",
    });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: { ...selection } })]),
    ).toMatchObject({ selection, value: "Claude Opus", note: null });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: selection }, [])]).note,
    ).toMatch(/^Studio: /);
  });
});

describe("deriveSideChatProviderModelRows", () => {
  const antigravity = ProviderInstanceId.make("antigravity");
  const antigravityProvider = {
    instanceId: antigravity,
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [
      { slug: "gemini-4-neon", name: "Gemini Neon", isCustom: false, capabilities: null },
      {
        slug: "gemini-4-helium",
        name: "Gemini Helium",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thinking_level",
              type: "select",
              role: "reasoning",
              label: "Thinking",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
            },
            {
              id: "agent",
              type: "select",
              label: "Agent",
              options: [
                { id: "build", label: "Build" },
                { id: "plan", label: "Plan" },
              ],
            },
          ],
        },
      },
    ],
  } as unknown as ServerProvider;

  it("derives unified model + effort/traits rows, defaults concrete models to low effort, and detects mixed state", () => {
    const laptop = target(
      "Laptop",
      {
        providerInstances: {
          [claude]: {
            driver: provider.driver,
            enabled: true,
            config: { customModels: ["my-fast"] },
          },
          [antigravity]: { driver: antigravityProvider.driver, enabled: true, config: {} },
        },
        providerModelPreferences: {
          [antigravity]: { hiddenModels: ["gemini-4-neon"], modelOrder: [] },
        },
        sideChat: {
          defaultEffort: "low",
          byProviderInstance: {
            [antigravity]: {
              model: "gemini-4-helium",
              options: [{ id: "thinking_level", value: "low" }],
            },
          },
        },
      },
      [provider, antigravityProvider],
    );

    const rows = deriveSideChatProviderModelRows([laptop]);
    expect(rows.map((row) => row.instanceId)).toEqual([claude, antigravity]);
    expect(rows[0]!.models.map((model) => model.slug)).toEqual(["opus", "my-fast"]);
    expect(rows[0]!.selectedModel).toBeNull();
    expect(rows[0]!.sameAsParentEffort).toBe("low");
    expect(rows[1]!.models.map((model) => model.slug)).toEqual(["gemini-4-helium"]);
    expect(rows[1]!.selectedModel).toBe("gemini-4-helium");
    expect(rows[1]!.selectedLabel).toBe("Gemini Helium");
    expect(rows[1]!.selectedModelOptions).toEqual([{ id: "thinking_level", value: "low" }]);
    // Plan agent is stripped from mobile side-chat descriptors.
    expect(
      rows[1]!.selectedModelDescriptors.find((descriptor) => descriptor.id === "agent"),
    ).toMatchObject({
      options: [{ id: "build", label: "Build" }],
    });
    expect(
      sideChatProviderPatchForDescriptorChange({
        model: "gemini-4-helium",
        descriptors: rows[1]!.selectedModelDescriptors,
        descriptorId: "thinking_level",
        nextValue: "high",
      }),
    ).toEqual({
      model: "gemini-4-helium",
      options: [{ id: "thinking_level", value: "high" }],
    });

    expect(
      sideChatProviderPatchForModelChange({
        row: rows[1]!,
        targets: [laptop],
        nextModel: "gemini-4-helium",
      }),
    ).toEqual({
      model: "gemini-4-helium",
      options: [{ id: "thinking_level", value: "low" }],
    });
    expect(
      sideChatProviderPatchForModelChange({ row: rows[1]!, targets: [laptop], nextModel: null }),
    ).toBeNull();
    expect(
      sideChatProviderPatchForSameAsParentEffortChange({
        targets: [laptop],
        effort: "low",
      }),
    ).toBeNull();
    expect(
      sideChatProviderPatchForSameAsParentEffortChange({
        targets: [laptop],
        effort: "inherit",
      }),
    ).toEqual({ effort: "inherit" });

    const studio = target(
      "Studio",
      {
        providerInstances: {
          [claude]: { driver: provider.driver, enabled: true, config: {} },
          [antigravity]: { driver: antigravityProvider.driver, enabled: true, config: {} },
        },
        sideChat: {
          defaultEffort: "medium",
          byProviderInstance: {
            [claude]: { model: "removed-slug" },
            [antigravity]: {
              model: "gemini-4-helium",
              options: [{ id: "thinking_level", value: "low" }],
            },
          },
        },
      },
      [provider, antigravityProvider],
    );

    expect(scopedSettingsAreMixed([laptop, studio], ["sideChat"])).toBe(true);
    const mixedRows = deriveSideChatProviderModelRows([laptop, studio]);
    expect(mixedRows[0]!.mixed).toBe(true);
    // Identical concrete model + options stays non-mixed even when legacy defaultEffort differs.
    expect(mixedRows[1]!.mixed).toBe(false);
    expect(mixedRows[1]!.selectedModel).toBe("gemini-4-helium");
    // Clearing to Same as parent across differing legacy defaultEffort writes an explicit effort.
    expect(
      sideChatProviderPatchForModelChange({
        row: mixedRows[1]!,
        targets: [laptop, studio],
        nextModel: null,
      }),
    ).toEqual({ effort: "low" });
    expect(
      sideChatProviderPatchForSameAsParentEffortChange({
        targets: [laptop, studio],
        effort: "low",
      }),
    ).toEqual({ effort: "low" });
    expect(sideChatResetPatch([laptop, studio])).toEqual({
      defaultEffort: "low",
      byProviderInstance: {
        [antigravity]: null,
        [claude]: null,
      },
    });

    // A provider enabled on only one machine stays non-mixed when comparing across targets.
    const claudeOnlyMachine = target(
      "Cloud",
      {
        providerInstances: {
          [claude]: { driver: provider.driver, enabled: true, config: {} },
        },
        sideChat: { defaultEffort: "medium", byProviderInstance: {} },
      },
      [provider],
    );
    const singleMachineRows = deriveSideChatProviderModelRows([laptop, claudeOnlyMachine]);
    expect(singleMachineRows.find((row) => row.instanceId === antigravity)?.mixed).toBe(false);

    const studioOnly = deriveSideChatProviderModelRows([studio]);
    expect(studioOnly[0]!.models.find((model) => model.slug === "removed-slug")).toMatchObject({
      isUnavailable: true,
    });
    // Backwards-compatible fallback: unconfigured provider inherits legacy defaultEffort ("medium").
    const studioLegacy = deriveSideChatProviderModelRows([
      target(
        "StudioLegacy",
        {
          providerInstances: {
            [antigravity]: { driver: antigravityProvider.driver, enabled: true, config: {} },
          },
          sideChat: { defaultEffort: "medium", byProviderInstance: {} },
        },
        [antigravityProvider],
      ),
    ]);
    expect(studioLegacy[0]!.selectedModel).toBeNull();
    expect(studioLegacy[0]!.sameAsParentEffort).toBe("medium");
  });
});
