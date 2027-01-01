import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isLspSupportedFilePath, type LspLocation } from "@t3tools/contracts/lsp";
import { T, useGT } from "gt-react";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { ArrowUpRightIcon, ListTreeIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { isElementOfAnyWindow, isShadowRootOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { wordsHast } from "~/markdown/wordsHast";
import { lspEnvironment } from "~/state/lsp";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";

const HOVER_DELAY_MS = 280;
const HOVER_DISMISS_DELAY_MS = 350;
const POPOVER_MARGIN = 10;
const HOVER_MAX_WIDTH = 460;
const REFERENCES_MAX_WIDTH = 520;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;

interface CodeHit {
  readonly filePath: string;
  readonly line: number; // 0-based
  readonly character: number; // 0-based UTF-16
  readonly symbolStart: number;
  readonly symbol: string;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly bottom: number;
    readonly right: number;
  };
}

interface HoverState {
  readonly hit: CodeHit;
  readonly markdown: string;
}

interface LocationsPopoverState {
  readonly kind: "definitions" | "references";
  readonly symbol: string;
  readonly rect: CodeHit["rect"];
  readonly locations: ReadonlyArray<LspLocation>;
  readonly loading: boolean;
}

function isPrimaryModifier(event: MouseEvent | KeyboardEvent | PointerEvent): boolean {
  const isMac =
    typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform);
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function rectContainsPoint(rect: DOMRect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.left - 1 &&
    x <= rect.right + 1 &&
    y >= rect.top - 2 &&
    y <= rect.bottom + 2
  );
}

function resolveCharacterOffsetInLine(
  lineEl: Element,
  clientX: number,
  clientY: number,
): { readonly character: number; readonly lineText: string; readonly charRect: DOMRect } | null {
  const doc = lineEl.ownerDocument;
  const walker = doc.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let totalText = "";
  let foundOffset: number | null = null;
  let foundRect: DOMRect | null = null;

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    const startOffset = totalText.length;
    totalText += text;
    if (foundOffset !== null || text.length === 0) continue;

    range.selectNodeContents(node);
    const rects = range.getClientRects();
    let inNode = false;
    for (let i = 0; i < rects.length; i += 1) {
      if (rectContainsPoint(rects[i]!, clientX, clientY)) {
        inNode = true;
        break;
      }
    }
    if (!inNode) continue;

    let lo = 0;
    let hi = text.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      const r = range.getBoundingClientRect();
      if (rectContainsPoint(r, clientX, clientY)) {
        foundOffset = startOffset + mid;
        foundRect = r;
        break;
      }
      if (clientY < r.top - 2 || (clientY <= r.bottom + 2 && clientX < r.left)) {
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (foundOffset === null) {
      for (let i = 0; i < text.length; i += 1) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect();
        if (rectContainsPoint(r, clientX, clientY)) {
          foundOffset = startOffset + i;
          foundRect = r;
          break;
        }
      }
    }
  }

  if (foundOffset === null || foundRect === null) return null;
  return { character: foundOffset, lineText: totalText, charRect: foundRect };
}

function resolveHitFromEvent(
  event: MouseEvent | PointerEvent,
  staticFilePath?: string | null,
): CodeHit | null {
  const path = event.composedPath().filter(isElementOfAnyWindow);
  const lineEl = path.find((el) => el.hasAttribute("data-line"));
  if (!lineEl) return null;
  // Deleted diff lines (and the old side of split diffs) do not match the current file on disk.
  if (
    lineEl.getAttribute("data-line-type") === "change-deletion" ||
    lineEl.closest("[data-deletions]") !== null
  ) {
    return null;
  }

  let filePath = staticFilePath ?? null;
  if (!filePath) {
    const root = lineEl.getRootNode();
    if (!isShadowRootOfAnyWindow(root)) return null;
    const rawTitle = root.querySelector("[data-title]")?.textContent?.trim() ?? null;
    filePath = rawTitle ? (rawTitle.split("→").at(-1)?.trim() ?? null) : null;
  }
  if (!filePath || !isLspSupportedFilePath(filePath)) return null;

  const lineNumber = Number(lineEl.getAttribute("data-line"));
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return null;

  const resolved = resolveCharacterOffsetInLine(lineEl, event.clientX, event.clientY);
  if (!resolved) return null;
  const { character, lineText, charRect } = resolved;
  if (!IDENT_CHAR_RE.test(lineText[character] ?? "")) return null;

  let start = character;
  let end = character + 1;
  while (start > 0 && IDENT_CHAR_RE.test(lineText[start - 1] ?? "")) start -= 1;
  while (end < lineText.length && IDENT_CHAR_RE.test(lineText[end] ?? "")) end += 1;
  const symbol = lineText.slice(start, end);
  if (symbol.length === 0) return null;

  return {
    filePath,
    line: lineNumber - 1,
    character,
    symbolStart: start,
    symbol,
    rect: {
      left: charRect.left,
      top: charRect.top,
      bottom: charRect.bottom,
      right: charRect.right,
    },
  };
}

function computePopoverStyle(
  anchor: CodeHit["rect"],
  view: Window,
  maxWidth: number,
  estimatedHeight: number,
): {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxWidth: number;
} {
  const width = Math.min(maxWidth, Math.max(220, view.innerWidth - POPOVER_MARGIN * 2));
  const left = Math.max(
    POPOVER_MARGIN,
    Math.min(anchor.left, view.innerWidth - width - POPOVER_MARGIN),
  );
  const spaceBelow = view.innerHeight - anchor.bottom - POPOVER_MARGIN;
  const spaceAbove = anchor.top - POPOVER_MARGIN;
  const placeBelow = spaceBelow >= Math.min(estimatedHeight, 180) || spaceBelow >= spaceAbove;
  if (placeBelow) {
    return {
      left,
      top: Math.min(anchor.bottom + 4, view.innerHeight - POPOVER_MARGIN - 80),
      maxWidth: width,
    };
  }
  return {
    left,
    bottom: Math.max(POPOVER_MARGIN, view.innerHeight - anchor.top + 4),
    maxWidth: width,
  };
}

const HOVER_MARKDOWN_COMPONENTS: Partial<Components> = {
  p: ({ children }) => <p className="my-1.5 leading-relaxed first:mt-0 last:mb-0">{children}</p>,
  pre: ({ children }) => (
    <pre className="my-1.5 overflow-x-auto rounded bg-muted/70 px-2 py-1.5 font-mono text-2xs leading-snug text-foreground first:mt-0 last:mb-0">
      {children}
    </pre>
  ),
  code: ({ children, className }) =>
    className ? (
      <code className="font-mono text-2xs">{children}</code>
    ) : (
      <code className="rounded bg-muted/80 px-1 py-0.5 font-mono text-2xs text-foreground">
        {children}
      </code>
    ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline underline-offset-2 hover:opacity-80"
    >
      {children}
    </a>
  ),
  ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-4">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-4">{children}</ol>,
  hr: () => <hr className="my-2 border-border/60" />,
};

function HoverMarkdown({ markdown }: { readonly markdown: string }) {
  const tree = wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: true,
    insights: false,
    extensions: {},
  });
  return (
    <div className="break-words text-xs text-popover-foreground">
      {toJsxRuntime(tree, {
        Fragment,
        jsx,
        jsxs,
        components: HOVER_MARKDOWN_COMPONENTS,
      })}
    </div>
  );
}

export interface CodeIntelligenceOverlayProps {
  readonly container: HTMLElement | null;
  readonly environmentId: EnvironmentId | null | undefined;
  readonly cwd: string | null | undefined;
  /** Fixed relative/host path for single-file views; omit in diff views to resolve per diff header. */
  readonly filePath?: string | null;
  /** Optional unsaved editor text for the current file. */
  readonly getFileContents?: (() => string | undefined) | undefined;
  readonly onOpenLocation: (location: LspLocation) => void;
  readonly disabled?: boolean;
}

export function CodeIntelligenceOverlay({
  container,
  environmentId,
  cwd,
  filePath,
  getFileContents,
  onOpenLocation,
  disabled = false,
}: CodeIntelligenceOverlayProps) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const portalContainer = usePortalContainer() ?? ownerWindow.document.body;
  const permitted = useAtomValue(lspEnvironment.hover.permissionAtom(environmentId ?? null));
  const runHover = useAtomCommand(lspEnvironment.hover, {
    reportFailure: false,
    reportDefect: false,
  });
  const runDefinition = useAtomCommand(lspEnvironment.definition, {
    reportFailure: false,
    reportDefect: false,
  });
  const runReferences = useAtomCommand(lspEnvironment.references, {
    reportFailure: false,
    reportDefect: false,
  });

  const [hoverState, setHoverState] = useState<HoverState | null>(null);
  const [locationsState, setLocationsState] = useState<LocationsPopoverState | null>(null);

  const hoverPopoverRef = useRef<HTMLDivElement>(null);
  const locationsPopoverRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const actionSeqRef = useRef(0);
  const hoverPointerOverCardRef = useRef(false);
  const lastHoverKeyRef = useRef<string | null>(null);
  const scopeKey = `${environmentId ?? ""}\0${cwd ?? ""}\0${filePath ?? ""}`;
  const scopeKeyRef = useRef(scopeKey);

  const cancelHoverRequest = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hoverAbortRef.current !== null) {
      hoverAbortRef.current.abort();
      hoverAbortRef.current = null;
    }
  };

  const cancelDismissTimer = () => {
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  };

  const cancelActionRequest = () => {
    actionSeqRef.current += 1;
    if (actionAbortRef.current !== null) {
      actionAbortRef.current.abort();
      actionAbortRef.current = null;
    }
  };

  const isPointerOverHoverCard = () => {
    if (!hoverPointerOverCardRef.current) return false;
    if (!hoverPopoverRef.current) {
      hoverPointerOverCardRef.current = false;
      return false;
    }
    return true;
  };

  const clearHover = () => {
    cancelHoverRequest();
    cancelDismissTimer();
    hoverPointerOverCardRef.current = false;
    lastHoverKeyRef.current = null;
    setHoverState(null);
  };

  const dismissAll = () => {
    clearHover();
    cancelActionRequest();
    setLocationsState(null);
  };

  const scheduleDismissHover = () => {
    if (dismissTimerRef.current !== null) return;
    dismissTimerRef.current = setTimeout(() => {
      dismissTimerRef.current = null;
      if (isPointerOverHoverCard()) return;
      hoverPointerOverCardRef.current = false;
      lastHoverKeyRef.current = null;
      setHoverState(null);
    }, HOVER_DISMISS_DELAY_MS);
  };

  const enabled = Boolean(container && !disabled && permitted && environmentId && cwd);

  const fetchReferencesForHit = async (
    hit: CodeHit,
    seq?: number,
    controller?: AbortController,
  ) => {
    if (!environmentId || !cwd) return;
    const requestScopeKey = scopeKey;
    clearHover();
    const requestController = controller ?? new AbortController();
    const requestSeq = seq ?? ++actionSeqRef.current;
    if (!controller) {
      if (actionAbortRef.current !== null) actionAbortRef.current.abort();
      actionAbortRef.current = requestController;
    }
    setLocationsState({
      kind: "references",
      symbol: hit.symbol,
      rect: hit.rect,
      locations: [],
      loading: true,
    });
    const contents = getFileContents?.();
    const res = await runReferences(
      {
        environmentId,
        input: {
          cwd,
          filePath: hit.filePath,
          line: hit.line,
          character: hit.character,
          ...(contents !== undefined ? { contents } : {}),
        },
      },
      { signal: requestController.signal },
    );
    if (
      requestController.signal.aborted ||
      actionSeqRef.current !== requestSeq ||
      scopeKeyRef.current !== requestScopeKey
    ) {
      return;
    }
    if (res._tag !== "Success") {
      setLocationsState(null);
      return;
    }
    setLocationsState({
      kind: "references",
      symbol: hit.symbol,
      rect: hit.rect,
      locations: res.value.locations,
      loading: false,
    });
  };

  const triggerDefinitionForHit = async (hit: CodeHit) => {
    if (!environmentId || !cwd) return;
    const requestScopeKey = scopeKey;
    cancelActionRequest();
    const requestSeq = actionSeqRef.current;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    const contents = getFileContents?.();
    const res = await runDefinition(
      {
        environmentId,
        input: {
          cwd,
          filePath: hit.filePath,
          line: hit.line,
          character: hit.character,
          ...(contents !== undefined ? { contents } : {}),
        },
      },
      { signal: controller.signal },
    );
    if (
      controller.signal.aborted ||
      actionSeqRef.current !== requestSeq ||
      scopeKeyRef.current !== requestScopeKey
    ) {
      return;
    }
    if (res._tag !== "Success") return;
    const locations = res.value.locations;
    if (locations.length === 1) {
      const target = locations[0]!;
      const isSamePosition = target.filePath === hit.filePath && target.line === hit.line + 1;
      if (!isSamePosition) {
        dismissAll();
        onOpenLocation(target);
        return;
      }
      // Cmd+Clicking a declaration jumps straight into finding its usages.
      await fetchReferencesForHit(hit, requestSeq, controller);
      return;
    }
    if (locations.length > 1) {
      clearHover();
      setLocationsState({
        kind: "definitions",
        symbol: hit.symbol,
        rect: hit.rect,
        locations,
        loading: false,
      });
      return;
    }
    await fetchReferencesForHit(hit, requestSeq, controller);
  };

  const resolveEventHit = useEffectEvent((event: MouseEvent | PointerEvent) =>
    resolveHitFromEvent(event, filePath),
  );

  const requestHoverForHit = useEffectEvent((hit: CodeHit) => {
    if (!environmentId || !cwd) return;
    const controller = new AbortController();
    hoverAbortRef.current = controller;
    const contents = getFileContents?.();
    void runHover(
      {
        environmentId,
        input: {
          cwd,
          filePath: hit.filePath,
          line: hit.line,
          character: hit.character,
          ...(contents !== undefined ? { contents } : {}),
        },
      },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag === "Success" && result.value.markdown) {
        setHoverState({ hit, markdown: result.value.markdown });
      } else if (!isPointerOverHoverCard()) {
        hoverPointerOverCardRef.current = false;
        lastHoverKeyRef.current = null;
        setHoverState(null);
      }
    });
  });

  const handleDefinitionEvent = useEffectEvent((hit: CodeHit) => {
    void triggerDefinitionForHit(hit);
  });

  const onClearHover = useEffectEvent(clearHover);
  const onDismissAll = useEffectEvent(dismissAll);
  const onScheduleDismissHover = useEffectEvent(scheduleDismissHover);
  const onCancelHoverRequest = useEffectEvent(cancelHoverRequest);
  const onCancelDismissTimer = useEffectEvent(cancelDismissTimer);
  const onIsPointerOverHoverCard = useEffectEvent(isPointerOverHoverCard);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches pointer, click, scroll, and keyboard listeners to the code viewer DOM container
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    if (!container || !enabled) return;

    let modLinkActive = false;
    const setModCursor = (active: boolean) => {
      if (modLinkActive === active) return;
      modLinkActive = active;
      container.style.cursor = active ? "pointer" : "";
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (onIsPointerOverHoverCard()) return;
      if (event.buttons !== 0) {
        onClearHover();
        setModCursor(false);
        return;
      }
      const hit = resolveEventHit(event);
      setModCursor(hit !== null && isPrimaryModifier(event));
      if (!hit) {
        onCancelHoverRequest();
        onScheduleDismissHover();
        return;
      }
      const key = `${hit.filePath}:${hit.line}:${hit.symbolStart}:${hit.symbol}`;
      if (key === lastHoverKeyRef.current) {
        onCancelDismissTimer();
        return;
      }
      lastHoverKeyRef.current = key;
      onCancelHoverRequest();
      onCancelDismissTimer();

      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        if (onIsPointerOverHoverCard()) return;
        requestHoverForHit(hit);
      }, HOVER_DELAY_MS);
    };

    const handlePointerLeave = () => {
      onCancelHoverRequest();
      setModCursor(false);
      onScheduleDismissHover();
    };

    const handleClickCapture = (event: MouseEvent) => {
      if (!isPrimaryModifier(event) || event.button !== 0) return;
      const hit = resolveEventHit(event);
      if (!hit) return;
      event.preventDefault();
      event.stopPropagation();
      handleDefinitionEvent(hit);
    };

    const handleScrollCapture = () => {
      onClearHover();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onDismissAll();
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control") {
        setModCursor(false);
      }
    };

    const handleWindowPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        isElementOfAnyWindow(target) &&
        (hoverPopoverRef.current?.contains(target) || locationsPopoverRef.current?.contains(target))
      ) {
        return;
      }
      onDismissAll();
    };

    container.addEventListener("pointermove", handlePointerMove);
    container.addEventListener("pointerleave", handlePointerLeave);
    container.addEventListener("click", handleClickCapture, true);
    container.addEventListener("scroll", handleScrollCapture, true);
    ownerWindow.addEventListener("keydown", handleKeyDown);
    ownerWindow.addEventListener("keyup", handleKeyUp);
    ownerWindow.addEventListener("pointerdown", handleWindowPointerDown, true);

    return () => {
      setModCursor(false);
      onDismissAll();
      container.removeEventListener("pointermove", handlePointerMove);
      container.removeEventListener("pointerleave", handlePointerLeave);
      container.removeEventListener("click", handleClickCapture, true);
      container.removeEventListener("scroll", handleScrollCapture, true);
      ownerWindow.removeEventListener("keydown", handleKeyDown);
      ownerWindow.removeEventListener("keyup", handleKeyUp);
      ownerWindow.removeEventListener("pointerdown", handleWindowPointerDown, true);
    };
  }, [container, enabled, ownerWindow, scopeKey]);

  const activeHover = enabled ? hoverState : null;
  const activeLocations = enabled ? locationsState : null;

  if (!portalContainer || (!activeHover && !activeLocations)) return null;

  const hoverPos = activeHover
    ? computePopoverStyle(activeHover.hit.rect, ownerWindow, HOVER_MAX_WIDTH, 220)
    : null;
  const locationsPos = activeLocations
    ? computePopoverStyle(activeLocations.rect, ownerWindow, REFERENCES_MAX_WIDTH, 280)
    : null;
  const locationsTitle = activeLocations?.kind === "definitions" ? gt`Definitions` : gt`References`;

  return createPortal(
    <>
      {activeHover && hoverPos && !activeLocations ? (
        <div
          ref={hoverPopoverRef}
          role="tooltip"
          style={{
            left: hoverPos.left,
            ...(hoverPos.top !== undefined ? { top: hoverPos.top } : {}),
            ...(hoverPos.bottom !== undefined ? { bottom: hoverPos.bottom } : {}),
            maxWidth: hoverPos.maxWidth,
          }}
          className="fixed z-50 flex max-h-72 flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
          onPointerEnter={() => {
            hoverPointerOverCardRef.current = true;
            cancelHoverRequest();
            cancelDismissTimer();
          }}
          onPointerLeave={() => {
            hoverPointerOverCardRef.current = false;
            scheduleDismissHover();
          }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            <HoverMarkdown markdown={activeHover.markdown} />
          </div>
          <div className="flex items-center gap-1 border-t border-border/60 bg-muted/30 px-2 py-1">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void triggerDefinitionForHit(activeHover.hit)}
            >
              <ArrowUpRightIcon className="size-3" />
              <T>Definition</T>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void fetchReferencesForHit(activeHover.hit)}
            >
              <ListTreeIcon className="size-3" />
              <T>References</T>
            </Button>
          </div>
        </div>
      ) : null}

      {activeLocations && locationsPos ? (
        <div
          ref={locationsPopoverRef}
          role="dialog"
          aria-label={locationsTitle}
          style={{
            left: locationsPos.left,
            ...(locationsPos.top !== undefined ? { top: locationsPos.top } : {}),
            ...(locationsPos.bottom !== undefined ? { bottom: locationsPos.bottom } : {}),
            maxWidth: locationsPos.maxWidth,
          }}
          className="fixed z-50 flex max-h-80 w-[440px] flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-xs">
              <span className="font-medium text-popover-foreground">{locationsTitle}</span>
              <code className="truncate rounded bg-muted px-1 py-0.5 font-mono text-2xs text-foreground">
                {activeLocations.symbol}
              </code>
              {!activeLocations.loading ? (
                <span className="text-muted-foreground">({activeLocations.locations.length})</span>
              ) : null}
            </div>
            <Button variant="ghost" size="icon-xs" aria-label={gt`Close`} onClick={dismissAll}>
              <XIcon className="size-3.5" />
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {activeLocations.loading ? (
              <div className="px-3 py-4 text-xs text-muted-foreground">
                <T>Searching...</T>
              </div>
            ) : activeLocations.locations.length === 0 ? (
              <div className="px-3 py-4 text-xs text-muted-foreground">
                <T>No locations found.</T>
              </div>
            ) : (
              activeLocations.locations.map((loc) => (
                <button
                  key={`${loc.filePath}:${loc.line}:${loc.character}`}
                  type="button"
                  className="flex w-full flex-col gap-0.5 px-3 py-1.5 text-left hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
                  onClick={() => {
                    dismissAll();
                    onOpenLocation(loc);
                  }}
                >
                  <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
                    {loc.filePath}:{loc.line}
                  </span>
                  {loc.preview ? (
                    <span className="truncate font-mono text-xs text-popover-foreground">
                      {loc.preview}
                    </span>
                  ) : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </>,
    portalContainer,
  );
}
