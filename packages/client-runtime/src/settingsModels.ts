import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type {
  ModelCapabilities,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelPreferences,
  resolveReportedProviderEnabled,
  type ServerSettings,
  type SideChatDefaultEffort,
  type SideChatProviderOverride,
  type SideChatSettingsPatch,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
  readCustomModelEntries,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { defaultSideChatOptionsForModel } from "@t3tools/shared/sideChatEffort";
import * as Equal from "effect/Equal";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { readInstanceCustomModels } from "./customModelEditor.ts";
import { sortModelsForProviderInstance } from "./modelOrdering.ts";
import { replaceDescriptorCurrentValue } from "./modelTraits.ts";
import { providerModelsForDisplay } from "./providerModels.ts";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "./state/providerInstanceDisplay.ts";

/** The settings that save a model, on the pages where one row edits every selected environment. */
export type ModelSettingKey =
  | "defaultModelSelection"
  | "fallbackModelSelection"
  | "textGenerationModelSelection";

export interface ModelSettingTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  /** Null until the environment's provider list arrives. */
  readonly providers: ReadonlyArray<ServerProvider> | null;
}

/** How a model setting reads while no model is chosen. */
export const UNSET_MODEL_LABELS: Readonly<Record<ModelSettingKey, string | Msg>> = {
  defaultModelSelection: msg("Automatic"),
  fallbackModelSelection: msg({ context: "no fallback model" })`None`,
  textGenerationModelSelection: msg("Automatic"),
};

/**
 * What clearing the setting saves. Text generation has no null: with its default selection, the
 * server writes text with another provider when that one cannot run.
 */
export const unsetModelSetting = (key: ModelSettingKey): ModelSelection | null =>
  DEFAULT_SERVER_SETTINGS[key];

const findProvider = (
  providers: ReadonlyArray<ServerProvider> | null,
  instanceId: ProviderInstanceId,
) => providers?.find((provider) => provider.instanceId === instanceId);

/** A saved selection can name a model by an alias. */
const findModel = (provider: ServerProvider | undefined, slug: string) =>
  provider?.models.find((model) => model.slug === slug) ??
  provider?.models.find((model) => model.aliases?.includes(slug) === true);

/** Why the provider of a saved model cannot run it, or null when it can. */
export function modelProviderNote(
  provider:
    | { readonly displayName: string; readonly enabled: boolean; readonly isAvailable: boolean }
    | undefined,
  resolve: M = mSource,
): string | null {
  if (!provider) return resolve(msg("This provider is not available on this environment."));
  if (!provider.enabled) return resolve(msg`${{ provider: provider.displayName }} is turned off.`);
  return provider.isAvailable
    ? null
    : resolve(msg`${{ provider: provider.displayName }} is unavailable.`);
}

/** What a model setting's row shows for the selected environments or checkouts. */
export function describeModelSetting(
  targets: ReadonlyArray<ModelSettingTarget>,
  key: ModelSettingKey,
  resolve: M = mSource,
): {
  /** Null when the targets differ or no model is chosen. */
  readonly selection: ModelSelection | null;
  readonly unset: boolean;
  readonly value: string;
  readonly note: string | null;
} {
  const first = targets[0];
  const saved = first?.settings[key] ?? null;
  const mixed = targets.some((target) => !Equal.equals(target.settings[key], saved));
  if (first === undefined || mixed) {
    return {
      selection: null,
      unset: false,
      value: resolve(msg({ context: "values differ across targets" })`Mixed`),
      note: null,
    };
  }
  if (saved === null || Equal.equals(saved, unsetModelSetting(key))) {
    return { selection: null, unset: true, value: resolve(UNSET_MODEL_LABELS[key]), note: null };
  }
  const notes = targets.flatMap((target) => {
    const note = savedModelNote(target, key, saved.instanceId, resolve);
    return note === null ? [] : [{ label: target.label, note }];
  });
  const noted = notes[0];
  return {
    selection: saved,
    unset: false,
    value:
      findModel(findProvider(first.providers, saved.instanceId), saved.model)?.name ?? saved.model,
    note:
      noted === undefined
        ? null
        : notes.length === targets.length
          ? noted.note
          : `${noted.label}: ${noted.note}`,
  };
}

/** Why one target cannot run the model saved on it, or null when it can. */
function savedModelNote(
  { projectId, providers, settings }: ModelSettingTarget,
  key: ModelSettingKey,
  instanceId: ProviderInstanceId,
  resolve: M,
): string | null {
  if (providers === null) return null;
  const generator =
    key === "textGenerationModelSelection"
      ? textGeneratorForSelection(settings, instanceId)
      : undefined;
  if (generator) {
    return modelProviderNote(
      {
        displayName: generator.label || instanceId,
        enabled: generator.enabled,
        isAvailable: true,
      },
      resolve,
    );
  }
  const provider = findProvider(providers, instanceId);
  return modelProviderNote(
    provider && {
      displayName: resolveProviderInstanceDisplayName(provider),
      enabled: resolveReportedProviderEnabled(settings, projectId, provider),
      isAvailable: provider.availability !== "unavailable",
    },
    resolve,
  );
}

/** Whether `target` can run the model `selection` names on the environment shown in the picker. */
function offersModel(
  target: ModelSettingTarget,
  shown: ModelSettingTarget,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  options: { readonly textGeneration?: boolean },
): boolean {
  const { instanceId, model } = selection;
  const { settings } = target;
  if (options.textGeneration === true) {
    const generator = textGeneratorForSelection(settings, instanceId);
    const shownGenerator = textGeneratorForSelection(shown.settings, instanceId);
    if (generator !== undefined || shownGenerator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        generator?.enabled === true &&
        generator.kind === shownGenerator?.kind &&
        generator.baseUrl === shownGenerator.baseUrl
      );
    }
  }
  if (target.providers === null) return true;
  const provider = findProvider(target.providers, instanceId);
  if (
    provider === undefined ||
    provider.driver !== findProvider(shown.providers, instanceId)?.driver ||
    provider.availability === "unavailable" ||
    !resolveReportedProviderEnabled(settings, target.projectId, provider) ||
    (options.textGeneration === true && provider.supportsTextGeneration === false)
  ) {
    return false;
  }
  const listed = findModel(provider, model);
  if (options.textGeneration === true && listed?.supportsTextGeneration === false) return false;
  if (listed !== undefined && !listed.isCustom) {
    return (
      settings.providerModelPreferences?.[instanceId]?.hiddenModels?.includes(listed.slug) !== true
    );
  }
  // The provider's list can lag behind a removed custom model, so the settings decide.
  const config = settings.providerInstances[instanceId]?.config;
  return (
    provider.driver !== "antigravity" &&
    config !== null &&
    typeof config === "object" &&
    readCustomModelEntries((config as { readonly customModels?: unknown }).customModels).some(
      ({ slug }) => slug === model,
    )
  );
}

/** Whether a target can run a model picked from the list of `shown`. */
export const offersPickedModel =
  (input: {
    readonly textGeneration?: boolean;
    /** The one whose models the picker lists. */
    readonly shown: ModelSettingTarget;
    readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  }) =>
  (target: ModelSettingTarget): boolean =>
    offersModel(target, input.shown, input.selection, input);

/** Keeps the saved model on every target that can't run a picked one, and says which those are. */
export function skipTargetsWithoutModel<
  Target extends {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
    readonly label: string;
  },
>(
  targets: ReadonlyArray<Target>,
  canRun: (target: Target) => boolean,
  resolve: M = mSource,
): {
  /** Whether a target keeps its saved model. */
  readonly keeps: (target: Pick<Target, "environmentId" | "projectId">) => boolean;
  /** To show next to the save, or null when the model goes everywhere. */
  readonly note: string | null;
} {
  const lacking = targets.filter((target) => !canRun(target));
  const note = resolve(
    msg`Model unavailable on ${{ environments: [...new Set(lacking.map(({ label }) => label))].join(", ") }}. Kept the existing selection there.`,
  );
  return {
    keeps: ({ environmentId, projectId }) =>
      lacking.some(
        (target) => target.environmentId === environmentId && target.projectId === projectId,
      ),
    note: lacking.length === 0 ? null : note,
  };
}

const textGenerationConfigs = new WeakMap<ServerConfig, ServerConfig>();

/** The config with only the providers and models that write text such as titles. */
export function textGenerationConfig(config: ServerConfig): ServerConfig {
  let filtered = textGenerationConfigs.get(config);
  if (filtered === undefined) {
    filtered = {
      ...config,
      providers: config.providers.flatMap((provider) =>
        provider.supportsTextGeneration === false
          ? []
          : [
              {
                ...provider,
                models: provider.models.filter((model) => model.supportsTextGeneration !== false),
              },
            ],
      ),
    };
    textGenerationConfigs.set(config, filtered);
  }
  return filtered;
}

/** Sentinel option id representing "Same as parent" in side-chat per-provider model pickers. */
export const SIDE_CHAT_SAME_AS_PARENT_VALUE = "t3:same-as-parent";

/** Ordered effort choices offered beside "Same as parent" model selection. */
export const SIDE_CHAT_SAME_AS_PARENT_EFFORTS: ReadonlyArray<SideChatDefaultEffort> = [
  "low",
  "medium",
  "high",
  "inherit",
];

export interface SideChatModelSettingsTarget {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider> | null;
  readonly managedPolicy?: ManagedPolicySummary | null | undefined;
}

export interface SideChatProviderModelOption {
  readonly slug: string;
  readonly name: string;
  readonly isCustom: boolean;
  readonly isUnavailable?: boolean;
}

export interface SideChatProviderModelRow {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  /** Full provider model catalog (built-in + custom, with capabilities) for native traits pickers. */
  readonly catalogModels: ReadonlyArray<ServerProviderModel>;
  /** Canonical saved model slug, or null when using "Same as parent" or mixed across targets. */
  readonly selectedModel: string | null;
  /** True when the selected environments disagree on this provider's side-chat configuration. */
  readonly mixed: boolean;
  /** Display name of the selected model when not mixed and not null. */
  readonly selectedLabel: string | null;
  /** Effective effort when `selectedModel === null`, or null when mixed. */
  readonly sameAsParentEffort: SideChatDefaultEffort | null;
  /** Saved native option selections when `selectedModel !== null` (falling back to default effort). */
  readonly selectedModelOptions: ReadonlyArray<ProviderOptionSelection>;
  /** Resolved native option descriptors for `selectedModel` (excluding plan agent, for mobile clients). */
  readonly selectedModelDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  /** Selectable models for this provider (respecting custom models, hidden models, and order). */
  readonly models: ReadonlyArray<SideChatProviderModelOption>;
}

/** Whether any selected environment differs from the built-in Side chat defaults. */
export function sideChatSettingsAreCustomized(
  targets: ReadonlyArray<Pick<SideChatModelSettingsTarget, "settings">>,
): boolean {
  return targets.some(
    (target) => !Equal.equals(target.settings.sideChat, DEFAULT_SERVER_SETTINGS.sideChat),
  );
}

/** Patch resetting Side chat settings across `targets` back to defaults (`Same as parent` + `Low`). */
export function sideChatResetPatch(
  targets: ReadonlyArray<Pick<SideChatModelSettingsTarget, "settings">>,
): SideChatSettingsPatch {
  const cleared: Record<string, null> = {};
  for (const target of targets) {
    for (const instanceId of Object.keys(target.settings.sideChat.byProviderInstance)) {
      cleared[instanceId] = null;
    }
  }
  return {
    defaultEffort: DEFAULT_SERVER_SETTINGS.sideChat.defaultEffort,
    ...(Object.keys(cleared).length > 0
      ? { byProviderInstance: cleared as Record<ProviderInstanceId, null> }
      : {}),
  };
}

function uniformDefaultEffort(
  targets: ReadonlyArray<Pick<SideChatModelSettingsTarget, "settings">>,
): SideChatDefaultEffort | null {
  const first = targets[0]?.settings.sideChat.defaultEffort;
  if (first === undefined) return DEFAULT_SERVER_SETTINGS.sideChat.defaultEffort;
  return targets.every((target) => target.settings.sideChat.defaultEffort === first) ? first : null;
}

/** Builds the per-provider override entry when the user changes a provider's Side chat model. */
export function sideChatProviderPatchForModelChange(input: {
  readonly row: Pick<SideChatProviderModelRow, "driver" | "catalogModels">;
  readonly targets: ReadonlyArray<Pick<SideChatModelSettingsTarget, "settings">>;
  readonly nextModel: string | null;
}): SideChatProviderOverride | null {
  if (input.nextModel === null) {
    // Clearing to null leaves targets diverged when their legacy defaultEffort values differ.
    return uniformDefaultEffort(input.targets) !== null
      ? null
      : { effort: DEFAULT_SERVER_SETTINGS.sideChat.defaultEffort };
  }
  const initialOptions = defaultSideChatOptionsForModel({
    provider: { driver: input.row.driver, models: input.row.catalogModels },
    model: input.nextModel,
    targetEffort: "low",
  });
  return {
    model: input.nextModel,
    ...(initialOptions && initialOptions.length > 0 ? { options: initialOptions } : {}),
  };
}

/** Builds the per-provider override entry when the user changes effort while on "Same as parent". */
export function sideChatProviderPatchForSameAsParentEffortChange(input: {
  readonly targets: ReadonlyArray<Pick<SideChatModelSettingsTarget, "settings">>;
  readonly effort: SideChatDefaultEffort;
}): SideChatProviderOverride | null {
  return uniformDefaultEffort(input.targets) === input.effort ? null : { effort: input.effort };
}

/** Builds the per-provider override entry when the user updates a concrete model's native traits. */
export function sideChatProviderPatchForModelOptionsChange(input: {
  readonly model: string;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
}): SideChatProviderOverride {
  return {
    model: input.model,
    ...(input.options && input.options.length > 0 ? { options: input.options } : {}),
  };
}

/** Builds the per-provider override entry after updating a single native option descriptor. */
export function sideChatProviderPatchForDescriptorChange(input: {
  readonly model: string;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly descriptorId: string;
  readonly nextValue: string | boolean;
}): SideChatProviderOverride {
  const nextOptions = buildProviderOptionSelectionsFromDescriptors(
    replaceDescriptorCurrentValue(input.descriptors, input.descriptorId, input.nextValue),
  );
  return sideChatProviderPatchForModelOptionsChange({ model: input.model, options: nextOptions });
}

function stripPlanAgentChoice(caps: ModelCapabilities): ModelCapabilities {
  if (!caps.optionDescriptors?.length) return caps;
  return {
    ...caps,
    optionDescriptors: caps.optionDescriptors.flatMap((descriptor) => {
      if (descriptor.type !== "select" || descriptor.id !== "agent") return [descriptor];
      const options = descriptor.options.filter((option) => option.id !== "plan");
      return options.length > 0 ? [{ ...descriptor, options }] : [];
    }),
  };
}

function normalizedOverrideForTarget(
  target: SideChatModelSettingsTarget,
  provider: Pick<ServerProvider, "instanceId" | "driver" | "models">,
  allModels: ReadonlyArray<ServerProviderModel>,
): {
  readonly model: string | null;
  readonly effort: SideChatDefaultEffort | null;
  readonly options: ReadonlyArray<ProviderOptionSelection>;
} {
  const override = Object.hasOwn(target.settings.sideChat.byProviderInstance, provider.instanceId)
    ? target.settings.sideChat.byProviderInstance[provider.instanceId]
    : undefined;
  const effort = override?.effort ?? target.settings.sideChat.defaultEffort;
  const rawModel = override?.model ?? null;
  const model =
    rawModel !== null
      ? (resolveSelectableModel(provider.driver, rawModel, allModels) ?? rawModel)
      : null;
  if (model === null) {
    return { model: null, effort, options: [] };
  }
  const options =
    override?.options ??
    (effort === "inherit"
      ? []
      : (defaultSideChatOptionsForModel({
          provider: { driver: provider.driver, models: allModels },
          model,
          targetEffort: effort,
        }) ?? []));
  // Concrete models are fully defined by `model` + `options`; ignore differing legacy `defaultEffort`.
  return { model, effort: null, options };
}

/**
 * Derives the unified per-provider side-chat model + effort/traits rows for the Side chats
 * settings section across web, desktop, mobile, and mobile-nitro.
 */
export function deriveSideChatProviderModelRows(
  targets: ReadonlyArray<SideChatModelSettingsTarget>,
  modelPreferencesFallback?: Partial<ModelPreferences>,
): ReadonlyArray<SideChatProviderModelRow> {
  if (targets.length === 0) return [];

  const collectedByInstance = new Map<
    ProviderInstanceId,
    {
      readonly provider: ServerProvider;
      readonly ownerTarget: SideChatModelSettingsTarget;
      readonly matchingTargets: SideChatModelSettingsTarget[];
    }
  >();
  for (const target of targets) {
    for (const provider of target.providers ?? []) {
      if (
        isProviderDriverKind(provider.driver) &&
        !isManagedDriverAllowed(target.managedPolicy ?? undefined, provider.driver)
      ) {
        continue;
      }
      if (!resolveReportedProviderEnabled(target.settings, null, provider)) continue;
      const existing = collectedByInstance.get(provider.instanceId);
      if (existing) {
        existing.matchingTargets.push(target);
      } else {
        collectedByInstance.set(provider.instanceId, {
          provider,
          ownerTarget: target,
          matchingTargets: [target],
        });
      }
    }
  }

  // Group by driver kind, default instance first, then custom instances (matching model pickers).
  const byDriver = new Map<
    ProviderDriverKind,
    Array<{
      readonly provider: ServerProvider;
      readonly ownerTarget: SideChatModelSettingsTarget;
      readonly matchingTargets: ReadonlyArray<SideChatModelSettingsTarget>;
    }>
  >();
  for (const item of collectedByInstance.values()) {
    const bucket = byDriver.get(item.provider.driver);
    if (bucket) bucket.push(item);
    else byDriver.set(item.provider.driver, [item]);
  }
  const ordered: Array<{
    readonly provider: ServerProvider;
    readonly ownerTarget: SideChatModelSettingsTarget;
    readonly matchingTargets: ReadonlyArray<SideChatModelSettingsTarget>;
  }> = [];
  for (const [driver, bucket] of byDriver) {
    const defaultId = defaultInstanceIdForDriver(driver);
    ordered.push(
      ...bucket.filter(({ provider }) => provider.instanceId === defaultId),
      ...bucket.filter(({ provider }) => provider.instanceId !== defaultId),
    );
  }

  const rows: SideChatProviderModelRow[] = [];
  for (const { provider, ownerTarget, matchingTargets } of ordered) {
    const instanceConfig = Object.hasOwn(
      ownerTarget.settings.providerInstances,
      provider.instanceId,
    )
      ? ownerTarget.settings.providerInstances[provider.instanceId]
      : undefined;
    const customModels = instanceConfig ? readInstanceCustomModels(instanceConfig) : [];
    const allModels = providerModelsForDisplay(provider.models, customModels);

    const primaryState = normalizedOverrideForTarget(ownerTarget, provider, allModels);
    const mixed = matchingTargets.some(
      (target) =>
        !Equal.equals(normalizedOverrideForTarget(target, provider, allModels), primaryState),
    );

    const canonicalSavedSlug = mixed ? null : primaryState.model;

    const preferences = resolveModelPreferences(ownerTarget.settings, modelPreferencesFallback)
      .providerModelPreferences[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const visible = sortModelsForProviderInstance(
      allModels.filter(
        (model) => model.isCustom || !hidden.has(model.slug) || model.slug === canonicalSavedSlug,
      ),
      { modelOrder: preferences?.modelOrder ?? [] },
    );

    const models: SideChatProviderModelOption[] = visible.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: model.isCustom,
    }));
    if (
      !mixed &&
      canonicalSavedSlug !== null &&
      !models.some((option) => option.slug === canonicalSavedSlug)
    ) {
      models.push({
        slug: canonicalSavedSlug,
        name: canonicalSavedSlug,
        isCustom: false,
        isUnavailable: true,
      });
    }

    if (models.length === 0 && !mixed && canonicalSavedSlug === null) {
      continue;
    }

    let acpRegistryAgentId: string | undefined;
    let acpRegistryIconUrl: string | undefined =
      provider.driver === "acpRegistry" ? provider.iconUrl : undefined;
    if (
      provider.driver === "acpRegistry" &&
      instanceConfig?.config !== null &&
      typeof instanceConfig?.config === "object"
    ) {
      const cfg = instanceConfig.config as Readonly<Record<string, unknown>>;
      if (cfg.source === "local") {
        acpRegistryAgentId = undefined;
        acpRegistryIconUrl = undefined;
      } else {
        if (typeof cfg.agentId === "string" && cfg.agentId.trim()) {
          acpRegistryAgentId = cfg.agentId.trim();
        }
        if (typeof cfg.registryIconUrl === "string" && cfg.registryIconUrl.trim()) {
          acpRegistryIconUrl = cfg.registryIconUrl.trim();
        }
      }
    }

    const selectedModel = mixed ? null : canonicalSavedSlug;
    const selectedLabel =
      selectedModel === null
        ? null
        : (models.find((option) => option.slug === selectedModel)?.name ?? selectedModel);
    const selectedModelOptions = mixed ? [] : primaryState.options;
    const selectedCaps =
      selectedModel === null
        ? null
        : (allModels.find((candidate) => candidate.slug === selectedModel)?.capabilities ?? null);
    const selectedModelDescriptors =
      selectedModel !== null && selectedCaps !== null
        ? getProviderOptionDescriptors({
            caps: stripPlanAgentChoice(selectedCaps),
            selections: selectedModelOptions,
          })
        : [];

    rows.push({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: resolveProviderInstanceDisplayName(provider),
      accentColor: normalizeProviderAccentColor(provider.accentColor),
      ...(acpRegistryAgentId === undefined ? {} : { acpRegistryAgentId }),
      ...(acpRegistryIconUrl === undefined ? {} : { acpRegistryIconUrl }),
      catalogModels: allModels,
      selectedModel,
      mixed,
      selectedLabel,
      sameAsParentEffort: mixed ? null : primaryState.effort,
      selectedModelOptions,
      selectedModelDescriptors,
      models,
    });
  }

  return rows;
}
