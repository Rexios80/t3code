import type {
  ModelCapabilities,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { SideChatSettings } from "@t3tools/contracts/settings";
import { DEFAULT_VARIANT_CHOICE_ID, resolveSelectableModel } from "./model.ts";

export const REASONING_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

const NON_LEVEL_CHOICE_IDS = new Set([
  "default",
  "auto",
  DEFAULT_VARIANT_CHOICE_ID,
  "ultracode",
  "persistent",
]);
const OFF_LEVEL_IDS = new Set(["off", "none"]);

const KNOWN_EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

function findReasoningSelectDescriptor(
  caps: ModelCapabilities | null | undefined,
): SelectDescriptor | null {
  const selectDescriptors = (caps?.optionDescriptors ?? []).filter(
    (descriptor): descriptor is SelectDescriptor => descriptor.type === "select",
  );
  const byRole = selectDescriptors.find((descriptor) => descriptor.role === "reasoning");
  if (byRole) return byRole;
  for (const id of REASONING_EFFORT_OPTION_IDS) {
    const match = selectDescriptors.find((descriptor) => descriptor.id === id);
    if (match) return match;
  }
  return null;
}

function orderedEffortLevels(descriptor: SelectDescriptor): ReadonlyArray<ProviderOptionChoice> {
  const promptInjected = new Set(descriptor.promptInjectedValues ?? []);
  const listed = descriptor.options.filter(
    (option) =>
      !promptInjected.has(option.id) && !NON_LEVEL_CHOICE_IDS.has(option.id.toLowerCase()),
  );
  if (listed.length < 2) return listed;
  const firstId = listed[0]!.id.toLowerCase();
  const lastId = listed.at(-1)!.id.toLowerCase();
  if (OFF_LEVEL_IDS.has(lastId)) return [...listed].reverse();
  const firstRank = KNOWN_EFFORT_RANK[firstId];
  const lastRank = KNOWN_EFFORT_RANK[lastId];
  if (firstRank !== undefined && lastRank !== undefined && firstRank > lastRank) {
    return [...listed].reverse();
  }
  return listed;
}

function resolveReasoningEffortChoice(
  descriptor: SelectDescriptor,
  target: "low" | "medium" | "high",
): string | null {
  const levels = orderedEffortLevels(descriptor);
  if (levels.length === 0) return null;
  const exact = levels.find((option) => option.id.toLowerCase() === target);
  if (exact) return exact.id;
  const active = levels.filter((option) => !OFF_LEVEL_IDS.has(option.id.toLowerCase()));
  const pool = active.length > 0 ? active : levels;
  if (target === "low") return pool[0]!.id;
  if (target === "medium") return pool[Math.floor((pool.length - 1) / 2)]!.id;
  return pool.at(-1)!.id;
}

function withReasoningEffortOption(
  selection: ModelSelection,
  descriptorId: string,
  value: string,
): ModelSelection {
  const existing = selection.options ?? [];
  const nextOptions: ReadonlyArray<ProviderOptionSelection> = [
    ...existing.filter((option) => option.id !== descriptorId),
    { id: descriptorId, value },
  ];
  return { instanceId: selection.instanceId, model: selection.model, options: nextOptions };
}

/**
 * Resolves the starting ModelSelection for a new side chat from the main chat's selection,
 * the provider's model catalog, and side chat settings.
 */
export function resolveSideChatModelSelection(input: {
  readonly parentSelection: ModelSelection;
  readonly provider: Pick<ServerProvider, "driver" | "models"> | null | undefined;
  readonly settings: SideChatSettings;
}): ModelSelection {
  const { parentSelection, provider, settings } = input;
  if (settings.defaultEffort === "inherit" || !provider) return parentSelection;

  const resolvedSlug =
    resolveSelectableModel(provider.driver, parentSelection.model, provider.models) ??
    parentSelection.model;
  const caps = provider.models.find((model) => model.slug === resolvedSlug)?.capabilities;
  const descriptor = findReasoningSelectDescriptor(caps);
  if (!descriptor) return parentSelection;

  const defaultChoice = resolveReasoningEffortChoice(descriptor, settings.defaultEffort);
  if (!defaultChoice) return parentSelection;

  return withReasoningEffortOption(parentSelection, descriptor.id, defaultChoice);
}

/** Convenience wrapper that looks up the parent selection's provider from a server config. */
export function resolveSideChatModelSelectionForConfig(input: {
  readonly parentSelection: ModelSelection;
  readonly config:
    | {
        readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>;
        readonly settings: { readonly sideChat: SideChatSettings };
      }
    | null
    | undefined;
}): ModelSelection {
  if (!input.config) return input.parentSelection;
  const provider = input.config.providers.find(
    (candidate) => candidate.instanceId === input.parentSelection.instanceId,
  );
  return resolveSideChatModelSelection({
    parentSelection: input.parentSelection,
    provider,
    settings: input.config.settings.sideChat,
  });
}
