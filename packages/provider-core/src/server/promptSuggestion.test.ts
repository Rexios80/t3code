import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { canSuggestFallbackPrompt, repeatsAttachmentPrompt } from "./promptSuggestion.ts";

describe("canSuggestFallbackPrompt", () => {
  const baseThread = {
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("t-1"),
    },
    delegatedFrom: undefined,
  } as Parameters<typeof canSuggestFallbackPrompt>[0]["appThread"];

  it("allows human prompts and automated server/provider wakes on normal threads", () => {
    for (const sender of [
      { createdBy: "user", creationSource: "web" },
      { createdBy: "user", creationSource: "mobile" },
      { createdBy: "agent", creationSource: "server" },
      { createdBy: "agent", creationSource: "provider" },
    ] as const) {
      assert.isTrue(
        canSuggestFallbackPrompt({
          appThread: baseThread,
          message: { ...sender, text: "Check status", attachments: [] },
        }),
        `${sender.createdBy}:${sender.creationSource}`,
      );
    }
  });

  it("rejects mcp sends, scheduled tasks, delegated threads, compaction, and resumes", () => {
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: baseThread,
        message: { createdBy: "agent", creationSource: "mcp", text: "Hi", attachments: [] },
      }),
    );
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: baseThread,
        message: {
          createdBy: "agent",
          creationSource: "server",
          text: "Cron",
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make("task:1"),
        },
      }),
    );
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: {
          ...baseThread,
          lineage: {
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("parent"),
          },
        } as Parameters<typeof canSuggestFallbackPrompt>[0]["appThread"],
        message: { createdBy: "agent", creationSource: "server", text: "Done", attachments: [] },
      }),
    );
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: baseThread,
        message: {
          createdBy: "agent",
          creationSource: "server",
          text: "/compact",
          attachments: [],
        },
      }),
    );
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: baseThread,
        message: { createdBy: "agent", creationSource: "server", text: "Wake", attachments: [] },
        resume: true,
      }),
    );
    assert.isFalse(
      canSuggestFallbackPrompt({
        appThread: baseThread,
        message: { createdBy: "agent", creationSource: "server", text: "Wake", attachments: [] },
        restartContinuationOfRunId: RunId.make("run:prev"),
      }),
    );
  });
});

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });
});
