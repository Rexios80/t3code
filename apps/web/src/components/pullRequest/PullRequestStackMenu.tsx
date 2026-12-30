import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestRef,
  PullRequestStack,
  PullRequestMergeMethod,
} from "@t3tools/contracts/pullRequest";
import { adjacentPullRequestStackLayer } from "@t3tools/client-runtime/pull-request-stack";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useMessages, msg, T, useGT, Var, plural, part, select } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "~/state/use-atom-command";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { Button } from "../ui/button";
import { Group } from "../ui/group";
import { Menu, MenuPopup, MenuTrigger, MenuItem, MenuGroup, MenuSeparator } from "../ui/menu";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import type { ChangeRequestTerminology } from "~/sourceControlPresentation";
import { PullRequestStackLayers } from "./PullRequestStackLayers";
import { PullRequestStackHeader } from "./PullRequestStackHeader";
import { PullRequestStackLayerContent } from "./PullRequestStackLayerContent";
import { PullRequestGlyph } from "./pullRequestIcons";
import { mergeHeadPin, readableFailure } from "./pullRequestDetail.logic";

import { changeRequestTermKind } from "./changeRequestTerm";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function StackStepButton({
  direction,
  layer,
  disabled,
  tooltipDisabled,
  shortcutLabel,
  onSelect,
  onIntent,
}: {
  direction: "previous" | "next";
  layer: PullRequestStack["layers"][number] | null;
  disabled: boolean;
  tooltipDisabled: boolean;
  shortcutLabel?: string | null | undefined;
  onSelect: (layerNumber: number) => void;
  onIntent: (layerNumber: number | null) => void;
}) {
  const gt = useGT();
  const title = layer ? layer.title || layer.headBranch : null;
  const label =
    direction === "previous"
      ? layer && title
        ? shortcutLabel
          ? gt`Previous stack layer: #${{ number: layer.number }} ${{ title }} (${{ shortcut: shortcutLabel }})`
          : gt`Previous stack layer: #${{ number: layer.number }} ${{ title }}`
        : gt`Previous stack layer`
      : layer && title
        ? shortcutLabel
          ? gt`Next stack layer: #${{ number: layer.number }} ${{ title }} (${{ shortcut: shortcutLabel }})`
          : gt`Next stack layer: #${{ number: layer.number }} ${{ title }}`
        : gt`Next stack layer`;
  const ariaLabel =
    direction === "previous"
      ? layer
        ? gt`Previous stack layer, #${{ number: layer.number }}`
        : gt`Previous stack layer`
      : layer
        ? gt`Next stack layer, #${{ number: layer.number }}`
        : gt`Next stack layer`;
  const Icon = direction === "previous" ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={disabled || layer === null}
          aria-label={ariaLabel}
          onClick={
            layer
              ? () => {
                  onIntent(null);
                  onSelect(layer.number);
                }
              : undefined
          }
          onPointerEnter={layer ? () => onIntent(layer.number) : undefined}
          onPointerLeave={
            layer
              ? (event) => {
                  if (event.currentTarget !== event.currentTarget.ownerDocument.activeElement) {
                    onIntent(null);
                  }
                }
              : undefined
          }
          onFocus={layer ? () => onIntent(layer.number) : undefined}
          onBlur={
            layer
              ? (event) => {
                  if (!event.currentTarget.matches(":hover")) onIntent(null);
                }
              : undefined
          }
        >
          <Icon aria-hidden className="size-3.5" />
        </Button>
      }
      label={label}
      disabled={tooltipDisabled || disabled || layer === null}
    />
  );
}

export function PullRequestStackMenu({
  hostLabel,
  terminology,
  stack,
  reference,
  environmentId,
  shownHeadSha,
  stale,
  canMerge,
  canRebase,
  canAutoMerge,
  preferAutoMerge,
  autoMergeArmed,
  canCancelAutoMerge,
  mergeMethod,
  onSelect,
  onActed,
  notice,
  onRetry,
  previousShortcutLabel,
  nextShortcutLabel,
}: {
  hostLabel: string;
  terminology: ChangeRequestTerminology;
  notice?: string | null;
  onRetry?: (() => void) | undefined;
  previousShortcutLabel?: string | null | undefined;
  nextShortcutLabel?: string | null | undefined;
  stack: PullRequestStack;
  reference: PullRequestRef;
  environmentId: EnvironmentId;
  /** The head of `reference` the reader was shown; the stack read can run ahead of it. */
  shownHeadSha: string | undefined;
  stale: boolean;
  canMerge: boolean;
  canRebase: boolean;
  /** The host can arm auto-merge for this layer and the open layers below it. */
  canAutoMerge: boolean;
  /** Checks are still running, so arming auto-merge leads over merging now. */
  preferAutoMerge: boolean;
  /** This layer carries a stack auto-merge request, which covers the layers below it. */
  autoMergeArmed: boolean;
  canCancelAutoMerge: boolean;
  mergeMethod: PullRequestMergeMethod;
  onSelect?: ((reference: PullRequestRef) => void) | undefined;
  onActed: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<
    "merge" | "enable-auto-merge" | "update-branch" | null
  >(null);
  const [pending, setPending] = useState(false);
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const setLayerIntent = usePullRequestIntentPrefetch((target) =>
    stack.layers.some((layer) => layer.number === target.number),
  );
  const top = stack.layers.at(-1);
  const unmerged = stack.layers.filter((layer) => layer.state !== "merged");
  const hasClosed = unmerged.some((layer) => layer.state !== "open");
  const position = stack.layers.findIndex((layer) => layer.number === reference.number) + 1;
  const mergeLayers = stack.layers.slice(0, position).filter((layer) => layer.state !== "merged");
  const selectedLayer = stack.layers[position - 1];
  const mergeHasClosed = mergeLayers.some((layer) => layer.state !== "open");
  const expectedStackHeads = unmerged.flatMap((layer) =>
    layer.headSha ? [{ number: layer.number, headSha: layer.headSha }] : [],
  );
  const hasUnknownHead = expectedStackHeads.length !== unmerged.length;
  const mergeDisabled =
    pending ||
    stale ||
    selectedLayer?.state !== "open" ||
    mergeLayers.some((layer) => !layer.headSha) ||
    mergeHasClosed ||
    mergeLayers.length === 0 ||
    mergeLayers.some((layer) => layer.isDraft);
  const staleReason = notice ?? gt`Checking the stack with the host…`;
  const rebaseDisabled = pending || stale || hasUnknownHead || hasClosed || unmerged.length === 0;
  const confirmTarget = confirmation === "update-branch" ? top : selectedLayer;
  // False without a confirmation, so the button does not dim while the dialog closes.
  const confirmDisabled =
    confirmation !== null &&
    (!confirmTarget?.headSha ||
      (confirmation === "merge"
        ? !canMerge || mergeDisabled
        : confirmation === "enable-auto-merge"
          ? !canAutoMerge || autoMergeArmed || mergeDisabled
          : !canRebase || rebaseDisabled));
  const run = async () => {
    if (!confirmation || !confirmTarget || confirmDisabled) return;
    const action = confirmation;
    const merging = action !== "update-branch";
    const actionHeads = (merging ? mergeLayers : unmerged).flatMap((layer) =>
      layer.headSha ? [{ number: layer.number, headSha: layer.headSha }] : [],
    );
    setPending(true);
    setConfirmation(null);
    const toastId = toastManager.add({
      type: "loading",
      title:
        action === "merge"
          ? m(msg("Merging stack..."))
          : action === "enable-auto-merge"
            ? m(msg("Enabling stack auto-merge..."))
            : m(msg("Rebasing stack...")),
    });
    const result = await runAction({
      environmentId,
      input: {
        ...reference,
        number: confirmTarget.number,
        stackNumber: stack.number,
        expectedStackHeads: actionHeads,
        ...mergeHeadPin(action, shownHeadSha),
        action,
        ...(merging ? { mergeMethod } : { updateMethod: "rebase" }),
      },
    });
    setPending(false);
    onActed();
    if (result._tag === "Failure") {
      toastManager.update(toastId, {
        type: "error",
        title:
          action === "merge"
            ? m(msg("Could not merge the stack"))
            : action === "enable-auto-merge"
              ? m(msg("Could not enable stack auto-merge"))
              : m(msg("Could not rebase the stack")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          merging
            ? m(
                msg(
                  "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
                ),
              )
            : m(
                msg(
                  "The host refused the rebase. A rebase stops at the first commit that does not apply cleanly.",
                ),
              ),
        ),
      });
    } else {
      toastManager.update(toastId, {
        type: "success",
        title:
          action === "merge"
            ? m(msg("Stack merge request completed"))
            : action === "enable-auto-merge"
              ? m(msg("Stack auto-merge enabled"))
              : m(msg("Stack rebased")),
        description:
          action === "merge"
            ? m(msg`${{ host: hostLabel }} merged the stack or added it to its merge queue.`)
            : action === "enable-auto-merge"
              ? m(
                  msg`${{ host: hostLabel }} merges the stack through #${{ number: reference.number }} once its requirements are met.`,
                )
              : undefined,
      });
    }
  };
  const cancelAutoMerge = async () => {
    if (pending || !canCancelAutoMerge) return;
    setPending(true);
    const result = await runAction({
      environmentId,
      input: { ...reference, stackNumber: stack.number, action: "disable-auto-merge" },
    });
    setPending(false);
    onActed();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not cancel stack auto-merge")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The host refused to cancel auto-merge. Refresh and try again.")),
        ),
      });
    }
  };
  const confirmationLayers = confirmation === "update-branch" ? unmerged : mergeLayers;
  const leadsWithAutoMerge = canAutoMerge && preferAutoMerge;
  const previousLayer = adjacentPullRequestStackLayer(stack, reference.number, -1);
  const nextLayer = adjacentPullRequestStackLayer(stack, reference.number, 1);
  const showStepper = Boolean(onSelect) && stack.layers.length > 1;
  const prefetchLayer = (layerNumber: number | null) => {
    if (layerNumber === null || !reference.host) {
      setLayerIntent(null);
      return;
    }
    setLayerIntent({
      environmentId,
      projectId: reference.projectId,
      host: reference.host,
      repository: reference.repository,
      number: layerNumber,
    });
  };
  const stackMenu = (
    <Menu
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setLayerIntent(null);
      }}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-label={gt`Stack ${{ number: stack.number }}, layer ${{ position }} of ${{ size: stack.layers.length }}`}
              />
            }
          >
            <PullRequestGlyph.stack aria-hidden className="size-3.5" />
            <span className="tabular-nums">
              {position}/{stack.layers.length}
            </span>
            {onRetry ? <TriangleAlertIcon aria-hidden className="size-3 text-warning" /> : null}
          </MenuTrigger>
        }
        label={
          <>
            <T>
              View stack #<Var>{stack.number}</Var>, layer <Var>{position}</Var> of{" "}
              <Var>{stack.layers.length}</Var>
            </T>
            {notice ? ` · ${notice}` : null}
          </>
        }
        disabled={open}
      />
      <MenuPopup align="start">
        <MenuGroup>
          <PullRequestStackHeader number={stack.number} notice={notice} stale={!!onRetry} />
          {onRetry ? (
            <MenuItem onClick={onRetry}>
              <T>Retry stack refresh</T>
            </MenuItem>
          ) : null}
          <PullRequestStackLayers
            stack={stack}
            reference={reference}
            pending={pending}
            onIntent={prefetchLayer}
            onSelect={
              onSelect
                ? (target) => {
                    setOpen(false);
                    setLayerIntent(null);
                    onSelect(target);
                  }
                : undefined
            }
          />
        </MenuGroup>
        {canMerge || canRebase || canAutoMerge || canCancelAutoMerge ? (
          <>
            <MenuSeparator />
            {canMerge && !autoMergeArmed ? (
              <MenuItem disabled={mergeDisabled} onClick={() => setConfirmation("merge")}>
                <PullRequestGlyph.merged aria-hidden />
                <T>
                  Merge stack (<Var>{mergeLayers.length}</Var>)
                </T>
              </MenuItem>
            ) : null}
            {canAutoMerge && !autoMergeArmed ? (
              <MenuItem
                disabled={mergeDisabled}
                onClick={() => setConfirmation("enable-auto-merge")}
              >
                <ClockIcon aria-hidden />
                <T>
                  Auto-merge stack (<Var>{mergeLayers.length}</Var>)
                </T>
              </MenuItem>
            ) : null}
            {autoMergeArmed && canCancelAutoMerge ? (
              <MenuItem disabled={pending} onClick={() => void cancelAutoMerge()}>
                <XIcon aria-hidden />
                <T>Cancel stack auto-merge</T>
              </MenuItem>
            ) : null}
            {canRebase ? (
              <MenuItem disabled={rebaseDisabled} onClick={() => setConfirmation("update-branch")}>
                <RefreshCwIcon aria-hidden />
                <T>Rebase stack</T>
              </MenuItem>
            ) : null}
            {mergeHasClosed || mergeLayers.some((layer) => layer.isDraft) ? (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                <T>Every layer being merged must be open and ready for review.</T>
              </p>
            ) : null}
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
  return (
    <>
      {showStepper ? (
        <Group aria-label={gt`Stack navigation`}>
          <StackStepButton
            direction="previous"
            layer={previousLayer}
            disabled={pending}
            tooltipDisabled={open}
            shortcutLabel={previousShortcutLabel}
            onSelect={(number) => onSelect?.({ ...reference, number })}
            onIntent={prefetchLayer}
          />
          {stackMenu}
          <StackStepButton
            direction="next"
            layer={nextLayer}
            disabled={pending}
            tooltipDisabled={open}
            shortcutLabel={nextShortcutLabel}
            onSelect={(number) => onSelect?.({ ...reference, number })}
            onIntent={prefetchLayer}
          />
        </Group>
      ) : (
        stackMenu
      )}
      {(leadsWithAutoMerge || canMerge) && !autoMergeArmed && selectedLayer?.state === "open" ? (
        <SharedTooltipTrigger
          render={
            <span className="inline-flex">
              <Button
                variant="default"
                size="xs"
                disabled={mergeDisabled && !stale}
                aria-disabled={mergeDisabled || undefined}
                aria-description={stale ? staleReason : undefined}
                onClick={
                  mergeDisabled
                    ? undefined
                    : () => setConfirmation(leadsWithAutoMerge ? "enable-auto-merge" : "merge")
                }
              >
                {leadsWithAutoMerge ? (
                  <ClockIcon aria-hidden className="size-3.5" />
                ) : (
                  <PullRequestGlyph.merged aria-hidden className="size-3.5" />
                )}
                {leadsWithAutoMerge ? <T>Auto-merge stack</T> : <T>Merge stack</T>}
              </Button>
            </span>
          }
          label={
            stale
              ? staleReason
              : gt`${plural(
                  { count: mergeLayers.length },
                  {
                    one: part`Merge stack through #${{ number: reference.number }} into ${{ base: stack.base }} (${{ count: mergeLayers.length }} ${select(
                      { term: changeRequestTermKind(terminology) },
                      {
                        mr: "merge request",
                        cr: "change request",
                        other: "pull request",
                      },
                    )})`,
                    other: part`Merge stack through #${{ number: reference.number }} into ${{ base: stack.base }} (${{ count: mergeLayers.length }} ${select(
                      { term: changeRequestTermKind(terminology) },
                      {
                        mr: "merge requests",
                        cr: "change requests",
                        other: "pull requests",
                      },
                    )})`,
                  },
                )}`
          }
        />
      ) : null}
      <Dialog
        open={confirmation !== null}
        onOpenChange={(value) => {
          if (!value) setConfirmation(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {confirmation === "merge"
                ? gt`${plural(
                    { count: mergeLayers.length },
                    {
                      one: part`Merge ${{ count: mergeLayers.length }} ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )}?`,
                      other: part`Merge ${{ count: mergeLayers.length }} ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge requests",
                          cr: "change requests",
                          other: "pull requests",
                        },
                      )}?`,
                    },
                  )}`
                : confirmation === "enable-auto-merge"
                  ? gt`${plural(
                      { count: mergeLayers.length },
                      {
                        one: part`Auto-merge ${{ count: mergeLayers.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )}?`,
                        other: part`Auto-merge ${{ count: mergeLayers.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge requests",
                            cr: "change requests",
                            other: "pull requests",
                          },
                        )}?`,
                      },
                    )}`
                  : gt`${plural(
                      { count: unmerged.length },
                      {
                        one: part`Rebase ${{ count: unmerged.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )}?`,
                        other: part`Rebase ${{ count: unmerged.length }} ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge requests",
                            cr: "change requests",
                            other: "pull requests",
                          },
                        )}?`,
                      },
                    )}`}
            </DialogTitle>
            <DialogDescription>
              {confirmation === "merge"
                ? gt`Merge #${{ number: reference.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method: mergeMethod }}. ${{ host: hostLabel }} checks their rules before merging or queueing them and rebases the remaining stack after merging.`
                : confirmation === "enable-auto-merge"
                  ? gt`Merge #${{ number: reference.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method: mergeMethod }} once every one of them meets the requirements on ${{ host: hostLabel }}. This may happen immediately.`
                  : gt`Rebase the remote branches from bottom to top onto ${{ base: stack.base }}. This rewrites branch history and may restart checks. If a layer fails, earlier updates remain.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
              {confirmationLayers.map((layer) => (
                <li
                  key={layer.number}
                  className="flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2"
                >
                  <PullRequestStackLayerContent layer={layer} compact />
                </li>
              ))}
            </ul>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmation(null)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={confirmDisabled} onClick={() => void run()}>
              {confirmation === "merge"
                ? gt`Merge stack`
                : confirmation === "enable-auto-merge"
                  ? gt`Enable auto-merge`
                  : gt`Rebase stack`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
