import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed, isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  globalIdleCompaction,
  idleCompactionPatch,
  resolveProviderInstanceEnabled,
  textGeneratorForSelection,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Struct from "effect/Struct";
import { T, useGT } from "gt-react";
import { CopyIcon } from "lucide-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { providerClients } from "./providerDriverMeta";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

type CopyTarget = Pick<ServerConfig, "settings" | "managedPolicy">;

function copyProviderInstances(source: ServerConfig["settings"], target: CopyTarget) {
  // The settings RPC replaces the whole map, including destination-only instances.
  const instances = { ...target.settings.providerInstances };
  for (const [id, instance] of Record.toEntries(source.providerInstances)) {
    const previous = instances[id];
    const client = providerClients.get(instance.driver);
    if (
      !client ||
      (previous && previous.driver !== instance.driver) ||
      !isManagedDriverAllowed(target.managedPolicy, instance.driver)
    ) {
      continue;
    }

    const config = Predicate.isObject(instance.config) ? instance.config : {};
    const local = Predicate.isObject(previous?.config) ? previous.config : {};
    if (
      instance.driver === "acpRegistry" &&
      (config.source === "local" ||
        !config.agentId ||
        (previous && (local.source === "local" || local.agentId !== config.agentId)))
    ) {
      continue;
    }

    const locked = target.managedPolicy?.limits?.providers?.lockedInstanceFields?.[instance.driver];
    const portable = Struct.pick(
      config,
      [
        "customModels",
        "autoCompactWindow",
        "idleCompaction",
        "gcpProject",
        "gcpLocation",
        "authMethod",
        "agentId",
        "distribution",
        "authMethodId",
        ...(!previous ? ["setupMode"] : []),
      ].filter(
        (key) =>
          Object.hasOwn(client.settingsSchema.fields, key) && !locked?.includes(`config.${key}`),
      ),
    );
    const enabled = resolveProviderInstanceEnabled(instance);
    instances[id] = {
      ...previous,
      ...Struct.pick(instance, ["driver", "displayName", "accentColor"]),
      ...(!previous || resolveProviderInstanceEnabled(previous) !== enabled ? { enabled } : {}),
      ...(Object.keys(portable).length > 0 && { config: { ...local, ...portable } }),
    };
  }
  return instances;
}

// Opt in portable fields. A full settings snapshot also contains host paths,
// commands, permissions, secret references and redaction markers.
function copyPatch(
  source: ServerConfig["settings"],
  target: CopyTarget,
  sourceProviders: ServerConfig["providers"],
  targetProviders: ServerConfig["providers"],
  includeProviders: boolean,
): ServerSettingsPatch {
  const providerInstances =
    includeProviders && !isManagedSettingPath(target.managedPolicy, "providerInstances")
      ? copyProviderInstances(source, target)
      : undefined;
  const isProviderCompatible = (instanceId: ProviderInstanceId): boolean => {
    const copied = providerInstances?.[instanceId];
    const original =
      source.providerInstances[instanceId] ??
      sourceProviders.find((provider) => provider.instanceId === instanceId);
    if (copied && copied !== target.settings.providerInstances[instanceId]) {
      return copied.driver === original?.driver && resolveProviderInstanceEnabled(copied);
    }
    return targetProviders.some(
      (provider) =>
        provider.instanceId === instanceId &&
        provider.enabled &&
        provider.driver === original?.driver,
    );
  };
  const sideChatOverrides: Record<string, unknown> = {};
  for (const [instanceId, override] of Object.entries(source.sideChat.byProviderInstance)) {
    if (
      isProviderCompatible(instanceId as ProviderInstanceId) &&
      !Equal.equals(
        override,
        target.settings.sideChat.byProviderInstance[instanceId as ProviderInstanceId],
      )
    ) {
      sideChatOverrides[instanceId] = override;
    }
  }
  for (const instanceId of Object.keys(target.settings.sideChat.byProviderInstance)) {
    if (
      !Object.hasOwn(source.sideChat.byProviderInstance, instanceId) &&
      isProviderCompatible(instanceId as ProviderInstanceId)
    ) {
      sideChatOverrides[instanceId] = null;
    }
  }
  const sideChatEffortDiffers = !Equal.equals(
    source.sideChat.defaultEffort,
    target.settings.sideChat.defaultEffort,
  );
  const sideChatPatch: NonNullable<ServerSettingsPatch["sideChat"]> | undefined =
    sideChatEffortDiffers || Object.keys(sideChatOverrides).length > 0
      ? {
          ...(sideChatEffortDiffers ? { defaultEffort: source.sideChat.defaultEffort } : {}),
          ...(Object.keys(sideChatOverrides).length > 0
            ? {
                byProviderInstance: sideChatOverrides as NonNullable<
                  NonNullable<ServerSettingsPatch["sideChat"]>["byProviderInstance"]
                >,
              }
            : {}),
        }
      : undefined;
  const preferences = {
    ...(providerInstances && { providerInstances }),
    ...(sideChatPatch !== undefined ? { sideChat: sideChatPatch } : {}),
    ...Struct.pick(source, [
      "responseStreamingMode",
      "enableProviderUpdateChecks",
      "continueThreadsAfterServerUpdate",
      "keepAwakeWhileAgentsWork",
      "speechModelId",
      "speechModelUnloadTimeout",
      "speechProjectCustomWords",
      "defaultAutoPull",
      "sidebarAutoSettleAfterDays",
      "sidebarAutoSettleKeepPullRequests",
      "sidebarAutoSettleOnMerge",
      "snoozeLimitedThreads",
      "autoResumeLimitedThreads",
      "snoozePresets",
      "hiddenThreadTags",
      "hideTaggedThreads",
      "threadGroupsEnabled",
      "promptSuggestionsEnabled",
      "backgroundCompactionEnabled",
      "backgroundActivity",
      "defaultThreadEnvMode",
      "newWorktreesStartFromOrigin",
      "worktreeSubmodules",
      "ghqCloneLayout",
      "threadTitleInstructions",
      "branchNamingMode",
      "branchNamePrefix",
      "branchNameInstructions",
      "removeAgentCreditsOnMerge",
      "sourceControlWritingStyle",
      "reviewGuidesEnabled",
      "reviewGuideInstructions",
      "pullRequestMergeMethod",
      "usagePriceOverrides",
      "usageModelAliases",
      "disabledSkills",
    ]),
    ...idleCompactionPatch(target.settings, globalIdleCompaction(source)),
    ...(source.favorites !== null && { favorites: source.favorites }),
    ...(source.providerModelPreferences !== null && {
      providerModelPreferences: source.providerModelPreferences,
    }),
  } satisfies ServerSettingsPatch;

  const modelKeys = [
    "defaultModelSelection",
    "fallbackModelSelection",
    "textGenerationModelSelection",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "speechPostProcessingModelSelection",
  ] as const;
  const models = Struct.pick(
    source,
    modelKeys.filter((key) => {
      const selection = source[key];
      if (!selection) return true;
      const { instanceId } = selection;
      const generator = textGeneratorForSelection(source, instanceId);
      const other = textGeneratorForSelection(target.settings, instanceId);
      if (generator || other) {
        return (
          other?.enabled && generator?.kind === other.kind && generator.baseUrl === other.baseUrl
        );
      }
      return isProviderCompatible(instanceId);
    }),
  );

  const patch = { ...preferences, ...models } satisfies ServerSettingsPatch;
  return Struct.pick(
    patch,
    Struct.keys(patch).filter((key) => {
      if (isManagedSettingPath(target.managedPolicy, key)) return false;
      if (key === "sideChat") return true;
      // These maps merge per entry. Destination-only entries survive a copy.
      if (key === "usageModelAliases" || key === "usagePriceOverrides") {
        return Object.entries(patch[key]).some(
          ([id, value]) => !Equal.equals(value, target.settings[key][id]),
        );
      }
      return !Equal.equals(patch[key], target.settings[key]);
    }),
  );
}

function MachineSelect({
  label,
  items,
  value,
  disabled,
  onChange,
}: {
  label: string;
  items: { value: EnvironmentId; label: string }[];
  value: EnvironmentId | null;
  disabled: boolean;
  onChange: (id: EnvironmentId | null) => void;
}) {
  const gt = useGT();
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select items={items} value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger id={id}>
          <SelectValue placeholder={gt`Choose a machine`} />
        </SelectTrigger>
        <SelectPopup>
          {items.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function CopySettingsForm({
  saving,
  onSavingChange,
  onSaved,
}: {
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onSaved: () => void;
}) {
  const gt = useGT();
  const [includeProviders, setIncludeProviders] = useState(true);
  const primaryId = usePrimaryEnvironmentId();
  const [sourceId, setSourceId] = useState(primaryId);
  const [targetId, setTargetId] = useState<EnvironmentId | null>(null);
  const { environments } = useEnvironments();
  const providers = useEnvironmentProviders();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected" && environment.serverConfig,
  );
  const items = connected.map((environment) => ({
    value: environment.environmentId,
    label: settingsScopeEnvironmentLabel(environment, environments),
  }));
  const source = connected.find((entry) => entry.environmentId === sourceId)?.serverConfig;
  const target = connected.find((entry) => entry.environmentId === targetId)?.serverConfig;
  const canWrite = useEnvironmentScope(targetId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(targetId, AuthProvidersManageScope);
  const updateSettings = useUpdateEnvironmentSettings(targetId);
  const disconnected = connected.length < 2;
  const patch =
    !disconnected && source && target && sourceId && targetId && canWrite
      ? copyPatch(
          source.settings,
          target,
          providers.get(sourceId) ?? [],
          providers.get(targetId) ?? [],
          includeProviders && canManageProviders,
        )
      : null;
  const notice = disconnected
    ? gt`Connect two environments to copy settings.`
    : target && !canWrite
      ? gt`Your session on this environment cannot change its settings.`
      : patch && Object.keys(patch).length === 0
        ? gt`No settings to copy. All compatible preferences already match.`
        : null;

  function copy() {
    if (!patch || notice || saving) return;
    onSavingChange(true);
    updateSettings(patch, {
      onFailed: () => onSavingChange(false),
      onSaved: () => {
        onSavingChange(false);
        onSaved();
        toastManager.add({ type: "success", title: gt`Settings copied` });
      },
    });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Copy settings`}</DialogTitle>
        <DialogDescription>
          {gt`This replaces thread, model, voice and Git preferences on the destination. Credentials, permissions, environment variables, commands and paths stay on each machine.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <MachineSelect
          label={gt`Source`}
          items={items}
          value={source ? sourceId : null}
          disabled={saving || disconnected}
          onChange={(id) => {
            setSourceId(id);
            if (id === targetId) setTargetId(null);
          }}
        />
        <MachineSelect
          label={gt`Destination`}
          items={items.filter(({ value }) => value !== sourceId)}
          value={target ? targetId : null}
          disabled={saving || disconnected || !source}
          onChange={setTargetId}
        />
        <label className="flex cursor-pointer items-center gap-2 text-sm has-data-disabled:cursor-default">
          <Checkbox
            checked={includeProviders && (!target || canManageProviders)}
            disabled={saving || disconnected || (!!target && !canManageProviders)}
            onCheckedChange={setIncludeProviders}
          />
          {gt`Include provider configurations`}
        </label>
        {notice ? (
          <p role="status" className="text-sm text-muted-foreground">
            {notice}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={saving} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button disabled={saving || !patch || !!notice} onClick={copy}>
          {saving ? gt`Saving…` : gt`Copy settings`}
        </Button>
      </DialogFooter>
    </>
  );
}

export function CopySettingsDialog() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) setOpen(next);
      }}
    >
      <DialogTrigger render={<Button size="xs" variant="ghost-muted" />}>
        <CopyIcon className="size-3" />
        {gt`Copy settings`}
      </DialogTrigger>
      <DialogPopup className="max-w-md" showCloseButton={!saving}>
        <CopySettingsForm
          saving={saving}
          onSavingChange={setSaving}
          onSaved={() => setOpen(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}
