import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
} from "@t3tools/contracts/orchestrationV2";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  isAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { causeErrorTag } from "@t3tools/shared/observability";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";
import { limitTitleMessage, type ThreadTitleMessage, VOICE_MESSAGE } from "./threadTitleContext.ts";

// A delivered steer has its own sender and attachments, with no inline history from the opening prompt.
export function promptSuggestionSource(
  turn: ProviderAdapterTurnInput,
  steer: ProviderAdapterTurnInput["message"] | undefined,
) {
  if (steer === undefined) return turn;
  const { appThread, threadId, runId } = turn;
  return { appThread, threadId, runId, message: steer };
}

// Check the current send. Tasks inherit their author's identity and imports lose the original sender.
export function canSuggestPrompt(turn: {
  readonly appThread: ProviderAdapterTurnInput["appThread"];
  readonly message: Omit<ProviderAdapterTurnInput["message"], "messageId">;
  readonly resume?: boolean;
  readonly restartContinuationOfRunId?: ProviderAdapterTurnInput["restartContinuationOfRunId"];
}): boolean {
  const { message } = turn;
  return (
    !turn.resume &&
    turn.restartContinuationOfRunId === undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    !isDelegatedAppThread(turn.appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}

/**
 * Eligibility for fallback text-generation prompt prediction: allows automated server/provider
 * wakes (PR watch, background tasks) in normal threads when the assistant hands back to the user.
 */
export function canSuggestFallbackPrompt(turn: Parameters<typeof canSuggestPrompt>[0]): boolean {
  if (canSuggestPrompt(turn)) return true;
  const { message } = turn;
  return (
    !turn.resume &&
    turn.restartContinuationOfRunId === undefined &&
    message.createdBy === "agent" &&
    (message.creationSource === "server" || message.creationSource === "provider") &&
    message.scheduledTaskId === undefined &&
    !isDelegatedAppThread(turn.appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}

/** Instruction for providers that predict the next prompt by sampling a throwaway turn. */
export const PROMPT_SUGGESTION_INSTRUCTION =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.";

const ATTACHMENT_PLACEHOLDER_OPENING = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(
  0,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.indexOf("."),
).toLowerCase();

// Suggestions insert only text. A model can echo the placeholder from any earlier upload,
// sometimes cut short, so match its opening rather than the whole string.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  const unprefixed = suggestion.replace(/^Ultrathink:\s*/i, "").toLowerCase();
  if (unprefixed.startsWith(ATTACHMENT_PLACEHOLDER_OPENING)) return true;
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.slice(turn.inlineContextLength).trim().toLowerCase() ===
      suggestion.toLowerCase()
  );
}

// Models sometimes explain that they have no prediction: "Next step isn't obvious, so no
// suggestion." Real prompts use the same words ("List errors only; no suggestions."), so match
// only the bare phrase and the two reported endings, with no quote or colon before them.
const NO_SUGGESTION_EXPLANATION =
  /^(?:(?:[^:"“‘`]*, so )?no suggestions?|(?:[^:"“‘`]*; )?nothing to suggest)[.!…]*$/i;

/** The trimmed suggestion to offer after `turn`, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  turn: Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength"> & {
    readonly appThread: Parameters<typeof isDelegatedAppThread>[0];
  },
  suggestion: string,
): string | null {
  const text = suggestion.trim();
  // Delegated threads have no one typing. Delegated completion wakes and PR watch updates
  // arrive as user input, so a prediction can imitate one even after a human turn.
  // Models asked to "reply with nothing" sometimes send a lone dash or ellipsis instead.
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    NO_SUGGESTION_EXPLANATION.test(text) ||
    isDelegatedAppThread(turn.appThread) ||
    text.startsWith("Delegated task") ||
    /^Update on pull request #\d+(?: \(|[,:])/i.test(text) ||
    repeatsAttachmentPrompt(turn, text)
  ) {
    return null;
  }
  return text;
}

const MAX_SUGGESTION_CONTEXT = 8_000;
const MAX_SUGGESTION_MESSAGE = 3_000;
const MAX_SUGGESTION_MESSAGES = 12;
const EARLIER_MESSAGES_OMITTED = "[Earlier messages omitted]\n\n";

const isAutomatedWakeMessage = (message: ThreadTitleMessage) =>
  message.role === "user" &&
  message.createdBy === "agent" &&
  (message.creationSource === "provider" || message.creationSource === "server");

/** Formats the recent user/assistant exchange for text-generation prompt prediction. */
export function formatPromptSuggestionContext(messages: ReadonlyArray<ThreadTitleMessage>): string {
  const kept: Array<string> = [];
  let remaining = MAX_SUGGESTION_CONTEXT - EARLIER_MESSAGES_OMITTED.length;
  let omitted = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const source = messages[index]!;
    const message = isAttachmentOnlyBootstrapPrompt(source.text) ? { ...source, text: "" } : source;
    if (
      message.role === "system" ||
      message.role === "reasoning" ||
      isCompactionCommandMessage(message) ||
      isAutomatedWakeMessage(message) ||
      (!message.text.trim() && !message.attachments?.length)
    ) {
      continue;
    }
    const text = assistantCitationsToPlainText(message.text).trim();
    const names = message.attachments
      ?.map((attachment) =>
        voiceMessageDuration(attachment) === null ? attachment.name : VOICE_MESSAGE,
      )
      .join(", ");
    const contents = [text, ...(names ? [`[Attachments: ${names}]`] : [])]
      .filter(Boolean)
      .join("\n");
    if (!contents) continue;
    // Without a completed assistant reply at the end, the text model has no outcome to follow up on.
    if (kept.length === 0 && message.role !== "assistant") return "";
    if (kept.length >= MAX_SUGGESTION_MESSAGES) {
      omitted = true;
      break;
    }
    const prefix = `${message.role.toUpperCase()}:\n`;
    const budget = Math.min(MAX_SUGGESTION_MESSAGE, remaining) - prefix.length - 2;
    const limited = budget > 0 ? limitTitleMessage(contents, budget) : "";
    if (!limited) {
      omitted = true;
      break;
    }
    if (limited !== contents) omitted = true;
    const entry = prefix + limited;
    kept.push(entry);
    remaining -= entry.length + 2;
  }
  if (kept.length === 0) return "";
  kept.reverse();
  return `${omitted ? EARLIER_MESSAGES_OMITTED : ""}${kept.join("\n\n")}`;
}

/**
 * Runs at most one prediction per thread in `scope`. A newer turn's prediction interrupts the
 * one it supersedes. Pass null to cancel it when the new turn needs no prediction.
 */
export const makeLatestPromptSampler = (scope: Scope.Scope, failureLog: string) => {
  const running = new Map<string, Fiber.Fiber<void>>();
  return Effect.fnUntraced(function* <E>(threadId: string, sample: Effect.Effect<void, E> | null) {
    const previous = running.get(threadId);
    if (previous !== undefined) yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
    if (sample === null) return;
    const fiber: Fiber.Fiber<void> = yield* sample.pipe(
      // Provider errors can carry response text, so only the tag is logged.
      Effect.catchCause((cause) => Effect.logDebug(failureLog, { error: causeErrorTag(cause) })),
      Effect.ensuring(
        Effect.sync(() => {
          if (running.get(threadId) === fiber) running.delete(threadId);
        }),
      ),
      // Adapters start predictions while settling a turn, often inside uninterruptible regions.
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    running.set(threadId, fiber);
  });
};
