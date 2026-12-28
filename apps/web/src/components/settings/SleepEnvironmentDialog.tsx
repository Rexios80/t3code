import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, Var, part, plural, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

const runningThreadCountAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentThreadShells.environmentThreadsAtom(environmentId)).filter((thread) =>
        isRunning(thread.status),
      ).length,
  ).pipe(Atom.withLabel(`sleep-environment-running-threads:${environmentId}`)),
);

export interface SleepEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function SleepEnvironmentDialog({
  target,
  onOpenChange,
}: {
  readonly target: SleepEnvironmentTarget | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  if (target === null) return null;
  return <SleepEnvironmentDialogContent target={target} onOpenChange={onOpenChange} />;
}

function SleepEnvironmentDialogContent({
  target,
  onOpenChange,
}: {
  readonly target: SleepEnvironmentTarget;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sleepHost = useAtomCommand(serverEnvironment.sleepHost, { reportFailure: false });
  const runningCount = useAtomValue(runningThreadCountAtom(target.environmentId));
  const [isSleeping, setIsSleeping] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const handleConfirm = async () => {
    if (isSleeping) return;
    setIsSleeping(true);
    const result = await sleepHost({ environmentId: target.environmentId, input: {} });
    if (result._tag === "Success") {
      onOpenChange(false);
      toastManager.add({
        type: "success",
        title: gt`Putting ${{ environment: target.label }} to sleep`,
      });
      return;
    }
    setIsSleeping(false);
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not put ${{ environment: target.label }} to sleep`,
        description:
          error instanceof Error ? thrownErrorMessage(error, messages) : gt`An error occurred.`,
      }),
    );
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !isSleeping) onOpenChange(false);
      }}
    >
      <AlertDialogPopup initialFocus={cancelRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Put <Var>{target.label}</Var> to sleep?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {runningCount > 0
              ? gt`${plural(
                  { count: runningCount },
                  {
                    one: part`${{ count: runningCount }} agent is currently running on ${{ environment: target.label }}. Putting this machine to sleep will pause running agents and disconnect T3 Code until it wakes.`,
                    other: part`${{ count: runningCount }} agents are currently running on ${{ environment: target.label }}. Putting this machine to sleep will pause running agents and disconnect T3 Code until it wakes.`,
                  },
                )}`
              : gt`${{ environment: target.label }} will go to sleep and T3 Code will disconnect until the machine wakes.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={isSleeping}
            render={<Button ref={cancelRef} variant="outline" disabled={isSleeping} />}
          >
            <span className="[text-box:trim-both_cap_alphabetic]">
              <T>Cancel</T>
            </span>
          </AlertDialogClose>
          <Button
            variant={runningCount > 0 ? "destructive" : "default"}
            disabled={isSleeping}
            onClick={() => void handleConfirm()}
          >
            {isSleeping ? <Spinner size="sm" /> : null}
            <span className="[text-box:trim-both_cap_alphabetic]">
              {isSleeping ? gt`Putting to sleep…` : gt`Put to sleep`}
            </span>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
