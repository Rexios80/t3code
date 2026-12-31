import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  diffSelectionBottom,
  relocateDiffReviewComment,
  resolveDiffReviewPosition,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { markdownPreviewAnnotationSide, toMarkdownPreviewFileDiff } from "./DiffMarkdownPreview";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
  markdownPreview?: FileDiffMetadata;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];
const EMPTY_ANNOTATIONS: DiffCommentLineAnnotation[] = [];

interface DraftTextStore {
  readonly get: (entryId: string) => string;
  readonly set: (entryId: string, text: string) => void;
  readonly clear: (entryId?: string) => void;
}

function createDraftTextStore(): DraftTextStore {
  let activeId: string | null = null;
  let activeText = "";
  return {
    get: (entryId) => (activeId === entryId ? activeText : ""),
    set: (entryId, text) => {
      activeId = entryId;
      activeText = text;
    },
    clear: (entryId) => {
      if (entryId === undefined || activeId === entryId) {
        activeId = null;
        activeText = "";
      }
    },
  };
}

interface DiffCommentDraftComposerProps {
  readonly entryId: string;
  readonly draftTextStore: DraftTextStore;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly ownerKey: string;
  readonly rangeLabel: string;
  readonly onCancel: (entryId: string) => void;
  readonly onSubmit: (entryId: string, text: string) => void;
  readonly onSend?: ((entryId: string, text: string) => void) | undefined;
}

function DiffCommentDraftComposer({
  entryId,
  draftTextStore,
  environmentId,
  projectId,
  ownerKey,
  rangeLabel,
  onCancel,
  onSubmit,
  onSend,
}: DiffCommentDraftComposerProps) {
  const gt = useGT();
  const [text, setText] = useState(() => draftTextStore.get(entryId));
  const handleTextChange = (nextText: string) => {
    draftTextStore.set(entryId, nextText);
    setText(nextText);
  };
  const quoteAction = {
    label: gt({
      context: "verb, quotes selected code into the prompt",
    })`Quote`,
    icon: <QuoteIcon className="size-3" aria-hidden="true" />,
    allowEmpty: true,
    onAction: (submittedText: string) => onSubmit(entryId, submittedText),
  };
  return (
    <DiffCommentAnnotation
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey}
      kind="draft"
      rangeLabel={rangeLabel}
      text={text}
      onTextChange={handleTextChange}
      onCancel={() => onCancel(entryId)}
      onComment={(submittedText) => (onSend ?? onSubmit)(entryId, submittedText)}
      onDelete={() => onCancel(entryId)}
      {...(onSend
        ? {
            submitLabel: gt({ context: "verb, sends the message" })`Send`,
            submitTarget: "send" as const,
            secondaryActions: [
              quoteAction,
              {
                label: gt`Add to draft`,
                onAction: (submittedText: string) => onSubmit(entryId, submittedText),
              },
            ],
          }
        : { secondaryActions: [quoteAction] })}
    />
  );
}

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function draftAnnotation(comment: ReviewCommentContext): DiffCommentLineAnnotation | null {
  const range = comment.selection;
  if (!range) return null;
  return {
    side: annotationSide(range),
    lineNumber: range.end,
    metadata: {
      entries: [{ id: comment.id, kind: "draft", range, rangeLabel: comment.rangeLabel, text: "" }],
    },
  };
}

function pushAnnotationEntry(
  annotations: DiffCommentLineAnnotation[],
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): void {
  const side = annotationSide(range);
  const existing = annotations.find(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (existing) {
    existing.metadata.entries.push(entry);
    return;
  }
  annotations.push({
    side,
    lineNumber: range.end,
    metadata: { entries: [entry] },
  });
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
    markdownPreview?: boolean;
  }>;
  pendingFiles: ReadonlyArray<FileDiffMetadata>;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  onSendComment?: (() => void) | undefined;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata, fileKey: string) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  onFileCollapsedChange: (fileKey: string, collapsed: boolean) => void;
  /** Git sends no patch for an image, so its row can show the file at this path instead. */
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
  renderMarkdownPreview?: (fileDiff: FileDiffMetadata) => ReactNode;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  codeViewKey,
  files,
  pendingFiles,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  onSendComment,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
  renderMarkdownPreview,
}: AnnotatableCodeViewProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const setReviewComments = useComposerDraftStore((store) => store.setReviewComments);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<{
    fileKey: string;
    filePath: string;
    previousFilePath: string;
    fileVersion: number;
    comment: ReviewCommentContext;
  } | null>(null);
  const [draftTextStore] = useState(createDraftTextStore);

  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  const selectedFileEntry = selectedLines ? filesByKey.get(selectedLines.id) : undefined;
  const selectedFileDiff = selectedFileEntry?.fileDiff;
  if (selectedLines && selectedFileEntry?.markdownPreview) {
    setSelectedLines(null);
  } else if (selectedLines && selectedFileDiff && !draft && options.diffStyle === "unified") {
    // Pierre pins the + to the lower endpoint. Stacked context rows have no left-side gutter.
    const bottom = diffSelectionBottom(selectedFileDiff, selectedLines.range);
    if (
      bottom.side === "deletions" &&
      resolveDiffReviewPosition(selectedFileDiff, bottom.lineNumber, bottom.side)?.kind !==
        "deleted"
    ) {
      setSelectedLines(null);
    }
  }
  const draftFile = draft ? filesByKey.get(draft.fileKey) : undefined;
  if (
    draft !== null &&
    (draftFile?.markdownPreview === true ||
      (!filesByKey.has(draft.fileKey) &&
        // Lazy placeholders have provisional change types, so match both paths instead.
        !pendingFiles.some(
          (file) =>
            resolveFileDiffPath(file) === draft.filePath &&
            resolveFileDiffPreviousPath(file) === draft.previousFilePath,
        )))
  ) {
    setDraft(null);
    setSelectedLines(null);
  }
  if (
    draft &&
    draftFile &&
    !draftFile.markdownPreview &&
    draftFile.fileVersion !== draft.fileVersion
  ) {
    // A refresh can move the quoted lines; keep the draft on them, not on their old line numbers.
    const moved = relocateDiffReviewComment(draftFile.fileDiff, draft.comment);
    setDraft({ ...draft, fileVersion: draftFile.fileVersion, comment: moved ?? draft.comment });
    if (moved?.selection && selectedLines?.id === draft.fileKey) {
      setSelectedLines({ id: draft.fileKey, range: moved.selection });
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued comments live in the composer draft store; a refreshed diff moves the lines they quote, so their label and excerpt follow
  useEffect(() => {
    if (reviewComments.length === 0) return;
    let hasSectionDiffComment = false;
    for (const comment of reviewComments) {
      if (comment.sectionId === sectionId && (comment.fenceLanguage ?? "diff") === "diff") {
        hasSectionDiffComment = true;
        break;
      }
    }
    if (!hasSectionDiffComment) return;
    const filesByPath = new Map<string, (typeof files)[number]>();
    for (const candidate of files) {
      if (!filesByPath.has(candidate.filePath)) filesByPath.set(candidate.filePath, candidate);
    }
    let moved = false;
    const next = reviewComments.map((comment) => {
      if (comment.sectionId !== sectionId || (comment.fenceLanguage ?? "diff") !== "diff") {
        return comment;
      }
      const file = filesByPath.get(comment.filePath);
      if (!file) return comment;
      const relocated = relocateDiffReviewComment(file.fileDiff, comment);
      if (!relocated || relocated.diff === comment.diff) return comment;
      moved = true;
      return { ...comment, ...relocated };
    });
    if (moved) setReviewComments(composerDraftTarget, next);
  }, [composerDraftTarget, files, reviewComments, sectionId, setReviewComments]);

  const draftEntry = draft ? draftAnnotation(draft.comment) : null;
  const commentsByFilePath =
    reviewComments.length === 0 ? null : new Map<string, Array<(typeof reviewComments)[number]>>();
  if (commentsByFilePath !== null) {
    for (const comment of reviewComments) {
      if (
        comment.sectionId !== sectionId ||
        (comment.fenceLanguage ?? "diff") !== "diff" ||
        comment.text.trim().length === 0
      ) {
        continue;
      }
      const existing = commentsByFilePath.get(comment.filePath);
      if (existing) existing.push(comment);
      else commentsByFilePath.set(comment.filePath, [comment]);
    }
  }
  const items: CodeViewDiffItem<DiffCommentAnnotationGroup>[] = files.map(
    ({ fileDiff, filePath, fileKey, fileVersion, collapsed, markdownPreview }) => {
      if (markdownPreview === true) {
        return {
          id: fileKey,
          type: "diff",
          fileDiff: toMarkdownPreviewFileDiff(fileDiff),
          annotations: [
            {
              side: markdownPreviewAnnotationSide(fileDiff),
              lineNumber: 0,
              metadata: { entries: [], markdownPreview: fileDiff },
            },
          ],
          collapsed,
          version: fnv1a32(`${fileVersion}:${collapsed ? "1" : "0"}:md`),
        };
      }
      const fileComments = commentsByFilePath?.get(filePath);
      const hasDraftForFile = draftEntry !== null && draft?.fileKey === fileKey;
      const imagePath = imagePreviewPath?.(fileDiff) ?? null;
      let annotations: DiffCommentLineAnnotation[];
      if (fileComments === undefined && !hasDraftForFile && imagePath === null) {
        annotations = EMPTY_ANNOTATIONS;
      } else {
        annotations = [];
        if (fileComments !== undefined) {
          for (const comment of fileComments) {
            const range = restoreDiffReviewCommentRange(fileDiff, comment);
            if (!range) continue;
            pushAnnotationEntry(annotations, range, {
              id: comment.id,
              kind: "comment",
              range,
              rangeLabel: comment.rangeLabel,
              text: comment.text,
            });
          }
        }
        if (hasDraftForFile && draftEntry !== null) {
          annotations.push(draftEntry);
        }
        if (imagePath !== null) {
          annotations.push({
            side: "additions" as const,
            lineNumber: 0,
            metadata: { entries: [], imagePath },
          });
        }
      }
      let versionInput = `${fileVersion}:${collapsed ? "1" : "0"}:${imagePath ?? ""}:`;
      if (annotations.length > 0) {
        let firstEntry = true;
        for (const annotation of annotations) {
          for (const entry of annotation.metadata.entries) {
            versionInput += `${firstEntry ? "" : ":"}${entry.id}:${entry.rangeLabel}:${entry.text}`;
            firstEntry = false;
          }
        }
      }
      return {
        id: fileKey,
        type: "diff",
        fileDiff,
        annotations,
        collapsed,
        version: fnv1a32(versionInput),
      };
    },
  );

  const removeEntry = (entryId: string) => {
    setSelectedLines(null);
    if (draft?.comment.id === entryId) {
      draftTextStore.clear(entryId);
      setDraft(null);
    } else {
      removeReviewComment(composerDraftTarget, entryId);
    }
  };
  const removeEntryStable = useStableCallback(removeEntry);

  const submitEntry = (entryId: string, text: string) => {
    if (draft?.comment.id !== entryId) return;
    draftTextStore.clear(entryId);
    addReviewComment(composerDraftTarget, { ...draft.comment, text: text.trim() });
    setSelectedLines(null);
    setDraft(null);
  };
  const submitEntryStable = useStableCallback(submitEntry);

  const sendEntry = (entryId: string, text: string) => {
    if (draft?.comment.id !== entryId) return;
    draftTextStore.clear(entryId);
    addReviewComment(
      composerDraftTarget,
      { ...draft.comment, text: text.trim() },
      { insertAtCaret: false },
    );
    setSelectedLines(null);
    setDraft(null);
    onSendComment?.();
  };
  const sendEntryStable = useStableCallback(sendEntry);

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range) return;
    const item = context.item;
    const file = filesByKey.get(item.id);
    if (item.type !== "diff" || !file) return;
    const id = nextFileCommentId();
    const filePath = resolveFileDiffPath(item.fileDiff);
    const comment = buildDiffReviewComment({
      id,
      sectionId,
      sectionTitle,
      filePath,
      fileDiff: item.fileDiff,
      range,
      text: "",
    });
    if (!comment) return;
    draftTextStore.clear();
    setDraft({
      fileKey: item.id,
      filePath,
      previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
      fileVersion: file.fileVersion,
      comment,
    });
  };

  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(onScroll ? { onScroll } : {})}
      {...(className ? { className } : {})}
      {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
      {...(renderHeaderMetadata
        ? {
            renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
              item.type === "diff"
                ? renderHeaderMetadata(filesByKey.get(item.id)?.fileDiff ?? item.fileDiff, item.id)
                : null,
          }
        : {})}
      {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      options={{
        ...options,
        enableGutterUtility: draft === null,
        enableLineSelection: draft === null,
        onGutterUtilityClick: beginComment,
        onItemCollapsedChange: (_item, nextItem) =>
          onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
      }}
      renderHeaderFilenameSuffix={(item) =>
        item.type === "diff"
          ? renderHeaderFilenameSuffix(filesByKey.get(item.id)?.fileDiff ?? item.fileDiff)
          : null
      }
      renderHeaderPrefix={(item) =>
        item.type === "diff"
          ? renderHeaderPrefix(
              filesByKey.get(item.id)?.fileDiff ?? item.fileDiff,
              item.id,
              item.collapsed === true,
            )
          : null
      }
      renderAnnotation={(...[annotation]) => {
        if (annotation.metadata.markdownPreview !== undefined) {
          return renderMarkdownPreview?.(annotation.metadata.markdownPreview) ?? null;
        }
        if (annotation.metadata.imagePath !== undefined) {
          return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
        }
        const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
        return (
          <div
            className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
          >
            {annotation.metadata.entries.map((entry) => {
              const ownerKey = JSON.stringify([
                environmentId,
                composerDraftTarget,
                codeViewKey,
                entry.id,
              ]);
              if (entry.kind === "draft") {
                return (
                  <DiffCommentDraftComposer
                    key={entry.id}
                    entryId={entry.id}
                    draftTextStore={draftTextStore}
                    environmentId={environmentId}
                    projectId={projectId}
                    ownerKey={ownerKey}
                    rangeLabel={entry.rangeLabel}
                    onCancel={removeEntryStable}
                    onSubmit={submitEntryStable}
                    onSend={onSendComment ? sendEntryStable : undefined}
                  />
                );
              }
              return (
                <DiffCommentAnnotation
                  key={entry.id}
                  environmentId={environmentId}
                  projectId={projectId}
                  ownerKey={ownerKey}
                  kind="comment"
                  rangeLabel={entry.rangeLabel}
                  text={entry.text}
                  onCancel={() => removeEntryStable(entry.id)}
                  onComment={(text) => submitEntryStable(entry.id, text)}
                  onDelete={() => removeEntryStable(entry.id)}
                />
              );
            })}
          </div>
        );
      }}
    />
  );
}
