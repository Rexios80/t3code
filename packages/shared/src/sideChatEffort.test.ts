import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultSideChatOptionsForModel,
  resolveSideChatModelSelection,
  resolveSideChatModelSelectionForConfig,
} from "./sideChatEffort.ts";

const antigravityId = ProviderInstanceId.make("antigravity");
const claudeId = ProviderInstanceId.make("claudeAgent");

const caps = (
  descriptors: NonNullable<ModelCapabilities["optionDescriptors"]>,
): ModelCapabilities => ({
  optionDescriptors: descriptors,
});

const antigravityProvider: Pick<ServerProvider, "instanceId" | "driver" | "models"> = {
  instanceId: antigravityId,
  driver: ProviderDriverKind.make("antigravity"),
  models: [
    {
      slug: "gemini-4-neon",
      name: "Gemini Neon",
      isCustom: false,
      capabilities: caps([
        {
          id: "reasoningEffort",
          type: "select",
          role: "reasoning",
          label: "Reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "xhigh", label: "Extra High" },
          ],
        },
        {
          id: "fastMode",
          type: "boolean",
          label: "Fast",
          currentValue: false,
        },
        {
          id: "neonOnly",
          type: "boolean",
          label: "Neon Only",
          currentValue: false,
        },
      ]),
    },
    {
      slug: "gemini-4-helium",
      name: "Gemini Helium",
      aliases: ["helium"],
      isCustom: false,
      capabilities: caps([
        {
          id: "thinking_level",
          type: "select",
          role: "reasoning",
          label: "Thinking",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "fastMode",
          type: "boolean",
          label: "Fast",
          currentValue: false,
        },
      ]),
    },
    {
      slug: "gemini-plain",
      name: "Gemini Plain",
      isCustom: false,
      capabilities: null,
    },
  ],
};

const claudeProvider: Pick<ServerProvider, "instanceId" | "driver" | "models"> = {
  instanceId: claudeId,
  driver: ProviderDriverKind.make("claudeAgent"),
  models: [
    {
      slug: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      isCustom: false,
      capabilities: caps([
        {
          id: "effort",
          type: "select",
          role: "reasoning",
          label: "Effort",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
        },
      ]),
    },
    {
      slug: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      isCustom: false,
      capabilities: caps([
        {
          id: "effort",
          type: "select",
          role: "reasoning",
          label: "Effort",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ]),
    },
  ],
};

describe("resolveSideChatModelSelection", () => {
  it("applies concrete model override with saved native options and strips stale incompatible options", () => {
    const parentSelection: ModelSelection = {
      instanceId: antigravityId,
      model: "gemini-4-neon",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "neonOnly", value: true },
      ],
    };

    expect(
      defaultSideChatOptionsForModel({ provider: antigravityProvider, model: "helium" }),
    ).toEqual([{ id: "thinking_level", value: "low" }]);

    const resolved = resolveSideChatModelSelection({
      parentSelection,
      provider: antigravityProvider,
      settings: {
        defaultEffort: "low",
        byProviderInstance: {
          [antigravityId]: {
            model: "helium",
            options: [
              { id: "thinking_level", value: "medium" },
              { id: "fastMode", value: true },
              { id: "staleOption", value: "foo" },
            ],
          },
        },
      },
    });

    expect(resolved).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-helium",
      options: [
        { id: "thinking_level", value: "medium" },
        { id: "fastMode", value: true },
      ],
    });
  });

  it("applies defaultEffort when concrete model override omits options, and drops options for models without capabilities", () => {
    const parentSelection: ModelSelection = {
      instanceId: antigravityId,
      model: "gemini-4-neon",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };

    expect(
      resolveSideChatModelSelection({
        parentSelection,
        provider: antigravityProvider,
        settings: {
          defaultEffort: "low",
          byProviderInstance: { [antigravityId]: { model: "gemini-4-helium" } },
        },
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-helium",
      options: [{ id: "thinking_level", value: "low" }],
    });

    expect(
      resolveSideChatModelSelection({
        parentSelection,
        provider: antigravityProvider,
        settings: {
          defaultEffort: "low",
          byProviderInstance: { [antigravityId]: { model: "gemini-plain" } },
        },
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-plain",
    });
  });

  it("supports per-provider effort override (including inherit) when model is Same as parent", () => {
    const parentSelection: ModelSelection = {
      instanceId: claudeId,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "max" }],
    };

    expect(
      resolveSideChatModelSelection({
        parentSelection,
        provider: claudeProvider,
        settings: {
          defaultEffort: "low",
          byProviderInstance: { [claudeId]: { effort: "inherit" } },
        },
      }),
    ).toEqual(parentSelection);

    expect(
      resolveSideChatModelSelection({
        parentSelection,
        provider: claudeProvider,
        settings: {
          defaultEffort: "low",
          byProviderInstance: { [claudeId]: { effort: "medium" } },
        },
      }),
    ).toEqual({
      instanceId: claudeId,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "medium" }],
    });
  });

  it("falls back cleanly to parent model when the saved override is missing from the catalog", () => {
    const parentSelection: ModelSelection = {
      instanceId: antigravityId,
      model: "gemini-4-neon",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };

    expect(
      resolveSideChatModelSelection({
        parentSelection,
        provider: antigravityProvider,
        settings: {
          defaultEffort: "medium",
          byProviderInstance: { [antigravityId]: { model: "removed-model" } },
        },
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-neon",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });
  });

  it("resolves provider config by instanceId and leaves unconfigured providers on parent model", () => {
    const config = {
      providers: [antigravityProvider, claudeProvider],
      settings: {
        sideChat: {
          defaultEffort: "low" as const,
          byProviderInstance: {
            [antigravityId]: {
              model: "gemini-4-helium",
              options: [{ id: "thinking_level", value: "low" }],
            },
          },
        },
      },
    };

    expect(
      resolveSideChatModelSelectionForConfig({
        parentSelection: {
          instanceId: claudeId,
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "high" }],
        },
        config,
      }),
    ).toEqual({
      instanceId: claudeId,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "low" }],
    });
  });
});
