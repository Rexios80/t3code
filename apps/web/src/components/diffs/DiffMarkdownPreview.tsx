import type { FileDiffMetadata } from "@pierre/diffs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { T, useGT } from "gt-react";
import { Code2Icon, EyeIcon } from "lucide-react";
import { useEffect, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { fileMarkdownBaseDir } from "~/components/files/FileMarkdownPreview";
import { isMarkdownPreviewFile } from "~/components/files/filePreviewMode";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { useStableCallback } from "~/hooks/useStableCallback";
import { resolveFileDiffPath } from "~/lib/diffRendering";

const MAX_CACHE_ENTRIES = 64;
const markdownPreviewCache = new Map<string, string>();
const EMPTY_PREVIEW_PATHS: ReadonlySet<string> = new Set();

function writeCachedMarkdown(key: string, value: string): void {
  if (markdownPreviewCache.has(key)) {
    markdownPreviewCache.delete(key);
  } else if (markdownPreviewCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = markdownPreviewCache.keys().next().value;
    if (oldest !== undefined) markdownPreviewCache.delete(oldest);
  }
  markdownPreviewCache.set(key, value);
}

export function useMarkdownPreviewPaths(scopeKey: string | null) {
  const [state, setState] = useState<{
    readonly scopeKey: string | null;
    readonly paths: ReadonlySet<string>;
  }>({ scopeKey: null, paths: EMPTY_PREVIEW_PATHS });
  const paths = state.scopeKey === scopeKey ? state.paths : EMPTY_PREVIEW_PATHS;

  const setActive = (path: string, active: boolean) => {
    setState((current) => {
      const base = current.scopeKey === scopeKey ? current.paths : EMPTY_PREVIEW_PATHS;
      if (base.has(path) === active) return current;
      const next = new Set(base);
      if (active) next.add(path);
      else next.delete(path);
      return { scopeKey, paths: next };
    });
  };

  return { paths, setActive };
}

/**
 * Full-file text directly available from a non-truncated single-hunk new or deleted diff,
 * used when no repository file-contents loader is available (such as turn or tool-call diffs).
 */
export function inlineMarkdownPreviewText(fileDiff: FileDiffMetadata): string | null {
  if (fileDiff.hunks.length !== 1) return null;
  const hunk = fileDiff.hunks[0];
  if (!hunk || hunk.collapsedBefore !== 0) return null;
  if (fileDiff.type === "new" && hunk.additionStart === 1) {
    return fileDiff.additionLines.join("");
  }
  if (fileDiff.type === "deleted" && hunk.deletionStart === 1) {
    return fileDiff.deletionLines.join("");
  }
  return null;
}

export function canPreviewMarkdownDiffFile(
  fileDiff: FileDiffMetadata,
  hasContentLoader: boolean,
): boolean {
  if (!isMarkdownPreviewFile(resolveFileDiffPath(fileDiff))) return false;
  return hasContentLoader || inlineMarkdownPreviewText(fileDiff) !== null;
}

export function markdownPreviewAnnotationSide(
  fileDiff: FileDiffMetadata,
): "additions" | "deletions" {
  return fileDiff.type === "deleted" ? "deletions" : "additions";
}

export function toMarkdownPreviewFileDiff(fileDiff: FileDiffMetadata): FileDiffMetadata {
  return {
    ...fileDiff,
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    ...(fileDiff.cacheKey ? { cacheKey: `${fileDiff.cacheKey}:markdown-preview` } : {}),
  };
}

export function DiffMarkdownPreviewToggle({
  active,
  onToggle,
}: {
  readonly active: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label = active ? gt`Show diff` : gt`Preview Markdown`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={label}
          aria-pressed={active}
          data-pressed={active ? "" : undefined}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        />
      }
      label={label}
    >
      {active ? <Code2Icon className="size-3" /> : <EyeIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}

type PreviewLoadState =
  | { readonly key: string; readonly status: "loaded"; readonly text: string }
  | { readonly key: string; readonly status: "error"; readonly message: string };

export function DiffMarkdownPreview({
  cacheKey,
  filePath,
  deleted,
  pending = false,
  inlineText,
  loadText,
  cwd,
  environmentId,
  threadRef,
  pullRequestPanelRef,
  workspaceMutationId,
  sourceControlContent,
  sourceControlMediaRepository,
}: {
  readonly cacheKey: string;
  readonly filePath: string;
  readonly deleted: boolean;
  readonly pending?: boolean;
  readonly inlineText?: string | null;
  readonly loadText?: (() => Promise<string>) | undefined;
  readonly cwd: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly pullRequestPanelRef?: ScopedThreadRef | undefined;
  readonly workspaceMutationId?: string | null | undefined;
  readonly sourceControlContent?: boolean | undefined;
  readonly sourceControlMediaRepository?: string | undefined;
}) {
  const gt = useGT();
  const [retryCount, setRetryCount] = useState(0);
  const requestKey = `${cacheKey}:${retryCount}`;
  const cachedText =
    inlineText !== null && inlineText !== undefined
      ? inlineText
      : markdownPreviewCache.get(cacheKey);
  const [loadState, setLoadState] = useState<PreviewLoadState | null>(null);
  const hasLoader = loadText !== undefined;
  const runLoadText = useStableCallback(() =>
    loadText ? loadText() : Promise.reject(new Error(gt`Markdown preview could not be loaded.`)),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full markdown file contents for diff preview
  useEffect(() => {
    if (pending || cachedText !== undefined || !hasLoader) return;
    let cancelled = false;
    void runLoadText().then(
      (text) => {
        writeCachedMarkdown(cacheKey, text);
        if (!cancelled) {
          setLoadState({ key: requestKey, status: "loaded", text });
        }
      },
      (cause: unknown) => {
        if (!cancelled) {
          setLoadState({
            key: requestKey,
            status: "error",
            message:
              cause instanceof Error && cause.message.length > 0
                ? cause.message
                : gt`Markdown preview could not be loaded.`,
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cacheKey, cachedText, gt, hasLoader, pending, requestKey, runLoadText]);

  const resolvedState =
    cachedText !== undefined
      ? ({ status: "loaded", text: cachedText } as const)
      : loadState?.key === requestKey
        ? loadState
        : ({ status: "loading" } as const);

  const imageBaseDir = cwd ? fileMarkdownBaseDir(cwd, filePath) : undefined;

  return (
    <div className="border-b border-border/60 bg-background font-sans text-foreground">
      {deleted ? (
        <div className="border-b border-border/60 bg-muted/30">
          <p className="mx-auto max-w-4xl px-6 py-1.5 text-2xs text-muted-foreground">
            <T>Showing previous version of deleted file.</T>
          </p>
        </div>
      ) : null}
      {resolvedState.status === "loading" ? (
        <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
          <Spinner size="sm" tone="muted" />
          <span>
            <T>Loading preview...</T>
          </span>
        </div>
      ) : resolvedState.status === "error" ? (
        <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-error">
          <p className="min-w-0 truncate">{resolvedState.message}</p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              markdownPreviewCache.delete(cacheKey);
              setRetryCount((count) => count + 1);
            }}
          >
            <T>Retry</T>
          </Button>
        </div>
      ) : resolvedState.text.trim().length === 0 ? (
        <p className="px-4 py-4 text-xs text-muted-foreground">
          <T>This file is empty.</T>
        </p>
      ) : (
        <ChatMarkdown
          text={maskMarkdownFrontmatter(resolvedState.text)}
          cwd={cwd}
          imageBaseDir={imageBaseDir}
          threadRef={threadRef}
          pullRequestPanelRef={pullRequestPanelRef}
          environmentId={environmentId}
          workspaceMutationId={workspaceMutationId}
          sourceControlContent={sourceControlContent}
          sourceControlMediaRepository={sourceControlMediaRepository}
          className="mx-auto max-w-4xl px-6 py-5"
        />
      )}
    </div>
  );
}
