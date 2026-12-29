import type { PullRequestRef, PullRequestStack } from "@t3tools/contracts/pullRequest";
import { CheckIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { MenuItem, MenuGroupLabel } from "../ui/menu";
import { PullRequestStackLayerContent } from "./PullRequestStackLayerContent";

export function PullRequestStackLayers({
  stack,
  reference,
  onSelect,
  onIntent,
  pending = false,
}: {
  stack: PullRequestStack;
  reference: PullRequestRef;
  onSelect?: ((reference: PullRequestRef) => void) | undefined;
  onIntent?: ((layerNumber: number | null) => void) | undefined;
  pending?: boolean;
}) {
  return (
    <div className="max-h-80 overflow-y-auto">
      {stack.layers.toReversed().map((layer) => {
        const isCurrent = layer.number === reference.number;
        return (
          <MenuItem
            key={layer.number}
            onClick={() => {
              onSelect?.({ ...reference, number: layer.number });
            }}
            onPointerEnter={!isCurrent && onIntent ? () => onIntent(layer.number) : undefined}
            onPointerLeave={
              !isCurrent && onIntent
                ? (event) => {
                    if (event.currentTarget !== event.currentTarget.ownerDocument.activeElement) {
                      onIntent(null);
                    }
                  }
                : undefined
            }
            onFocus={!isCurrent && onIntent ? () => onIntent(layer.number) : undefined}
            onBlur={
              !isCurrent && onIntent
                ? (event) => {
                    if (!event.currentTarget.matches(":hover")) onIntent(null);
                  }
                : undefined
            }
            disabled={!onSelect || pending}
            aria-current={layer.number === reference.number ? "true" : undefined}
          >
            <PullRequestStackLayerContent layer={layer} />
            <CheckIcon
              aria-hidden
              className={cn("size-3.5 shrink-0", layer.number !== reference.number && "invisible")}
            />
          </MenuItem>
        );
      })}
      <MenuGroupLabel>↳ {stack.base}</MenuGroupLabel>
    </div>
  );
}
