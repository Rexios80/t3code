import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildCodexGlobalAgentInstructionsContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with browser and device tools", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true },
    );

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });

  it("chunks oversized global ~/.agents/AGENTS.md instructions within Codex's per-entry cap", () => {
    const line = "Follow repository conventions and verify every change.\n";
    const bigInstructions = `<user_global_instructions source="~/.agents/AGENTS.md">\n${line.repeat(180)}</user_global_instructions>`;
    const entries = buildCodexGlobalAgentInstructionsContext(bigInstructions);
    const keys = Object.keys(entries);
    NodeAssert.ok(keys.length >= 2);
    NodeAssert.deepEqual(
      keys,
      keys.map(
        (_, index) => `t3_code_user_global_instructions_${String(index + 1).padStart(2, "0")}`,
      ),
    );
    for (const [key, entry] of Object.entries(entries)) {
      const bytes = Buffer.byteLength(entry.value, "utf8");
      NodeAssert.ok(
        bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeded Codex per-entry cap (${bytes} bytes)`,
      );
      NodeAssert.equal(entry.kind, "application");
    }
    NodeAssert.equal(
      Object.values(entries)
        .map((entry) => entry.value)
        .join("\n"),
      bigInstructions,
    );
  });
});
