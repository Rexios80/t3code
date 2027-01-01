import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  chunkTextByUtf8Bytes,
  formatGlobalAgentInstructions,
  GLOBAL_AGENTS_MD_MAX_BYTES,
  matchesExistingInstructionFile,
  readGlobalAgentInstructions,
  resolveUserHomeDirectory,
} from "./globalAgentInstructions.ts";

describe("resolveUserHomeDirectory", () => {
  it("resolves home across POSIX and Windows environments and respects explicit empty isolation", () => {
    assert.equal(
      resolveUserHomeDirectory("darwin", { HOME: "/Users/ada" }, "/fallback"),
      "/Users/ada",
    );
    assert.equal(resolveUserHomeDirectory("darwin", { HOME: "" }, "/fallback"), undefined);
    assert.equal(
      resolveUserHomeDirectory("darwin", { HOME: "", USERPROFILE: "/other" }, "/fallback"),
      undefined,
    );
    assert.equal(resolveUserHomeDirectory("darwin", { HOME: undefined }, "/fallback"), "/fallback");
    assert.equal(resolveUserHomeDirectory("darwin", {}, "/fallback"), "/fallback");
    assert.equal(
      resolveUserHomeDirectory("win32", { USERPROFILE: "C:\\Users\\ada" }, "C:\\fallback"),
      "C:\\Users\\ada",
    );
    assert.equal(
      resolveUserHomeDirectory("win32", { userprofile: "C:\\Users\\ada" }, "C:\\fallback"),
      "C:\\Users\\ada",
    );
    assert.equal(
      resolveUserHomeDirectory(
        "win32",
        { HOMEDRIVE: "C:", HOMEPATH: "\\Users\\ada" },
        "C:\\fallback",
      ),
      "C:\\Users\\ada",
    );
    assert.equal(resolveUserHomeDirectory("win32", { USERPROFILE: "" }, "C:\\fallback"), undefined);
    assert.equal(
      resolveUserHomeDirectory(
        "win32",
        { USERPROFILE: "", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\ada" },
        "C:\\fallback",
      ),
      undefined,
    );
    assert.equal(
      resolveUserHomeDirectory("win32", { USERPROFILE: undefined }, "C:\\fallback"),
      "C:\\fallback",
    );
  });
});

describe("chunkTextByUtf8Bytes", () => {
  it("keeps short text intact and splits long text without breaking UTF-8 codepoints", () => {
    assert.deepEqual(chunkTextByUtf8Bytes("hello", 100), ["hello"]);
    assert.deepEqual(chunkTextByUtf8Bytes("aa\nbb\ncc", 5), ["aa\nbb", "cc"]);
    assert.deepEqual(chunkTextByUtf8Bytes("aa\n\nbb", 4), ["aa\n", "bb"]);
    const emojiChunks = chunkTextByUtf8Bytes("😀😀😀", 6);
    assert.deepEqual(emojiChunks, ["😀", "😀", "😀"]);
    for (const chunk of emojiChunks) {
      assert.isAtMost(new TextEncoder().encode(chunk).length, 6);
    }
  });
});

it.layer(NodeServices.layer)("readGlobalAgentInstructions", (it) => {
  it.effect(
    "reads ~/.agents/AGENTS.md and skips injection when a native file symlinks to or equals it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-global-agents-" });
        const userHome = path.join(root, "home");
        const agentsMd = path.join(userHome, ".agents", "AGENTS.md");
        const nativeFile = path.join(userHome, ".claude", "CLAUDE.md");

        // Missing ~/.agents/AGENTS.md
        assert.isUndefined(
          yield* readGlobalAgentInstructions({
            fileSystem,
            path,
            platform,
            environment: { HOME: userHome, USERPROFILE: userHome },
            homeDirectory: userHome,
            nativeInstructionPaths: [nativeFile],
          }),
        );

        yield* fileSystem.makeDirectory(path.dirname(agentsMd), { recursive: true });
        yield* fileSystem.writeFileString(agentsMd, "Always run tests.\n");

        // Present without native file -> injected
        assert.equal(
          yield* readGlobalAgentInstructions({
            fileSystem,
            path,
            platform,
            environment: { HOME: userHome, USERPROFILE: userHome },
            homeDirectory: userHome,
            nativeInstructionPaths: [nativeFile],
          }),
          formatGlobalAgentInstructions("Always run tests."),
        );

        // Native file with identical content (different line endings) -> skipped
        yield* fileSystem.makeDirectory(path.dirname(nativeFile), { recursive: true });
        yield* fileSystem.writeFileString(nativeFile, "Always run tests.\r\n");
        assert.isUndefined(
          yield* readGlobalAgentInstructions({
            fileSystem,
            path,
            platform,
            environment: { HOME: userHome, USERPROFILE: userHome },
            homeDirectory: userHome,
            nativeInstructionPaths: [nativeFile],
          }),
        );

        // Native file with different provider-specific content -> still includes ~/.agents/AGENTS.md
        yield* fileSystem.writeFileString(nativeFile, "Claude-specific override.\n");
        assert.equal(
          yield* readGlobalAgentInstructions({
            fileSystem,
            path,
            platform,
            environment: { HOME: userHome, USERPROFILE: userHome },
            homeDirectory: userHome,
            nativeInstructionPaths: [nativeFile],
          }),
          formatGlobalAgentInstructions("Always run tests."),
        );

        // Native file symlinks to ~/.agents/AGENTS.md -> skipped
        if (platform !== "win32") {
          yield* fileSystem.remove(nativeFile);
          yield* fileSystem.symlink(agentsMd, nativeFile);
          assert.isTrue(
            yield* matchesExistingInstructionFile({
              fileSystem,
              path,
              targetPath: agentsMd,
              candidatePaths: [nativeFile],
            }),
          );
          assert.isUndefined(
            yield* readGlobalAgentInstructions({
              fileSystem,
              path,
              platform,
              environment: { HOME: userHome, USERPROFILE: userHome },
              homeDirectory: userHome,
              nativeInstructionPaths: [nativeFile],
            }),
          );
        }
      }),
  );

  it.effect("caps oversized ~/.agents/AGENTS.md at GLOBAL_AGENTS_MD_MAX_BYTES", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-global-agents-cap-" });
      const agentsMd = path.join(root, ".agents", "AGENTS.md");
      yield* fileSystem.makeDirectory(path.dirname(agentsMd), { recursive: true });
      yield* fileSystem.writeFileString(agentsMd, "a".repeat(GLOBAL_AGENTS_MD_MAX_BYTES + 128));

      const result = yield* readGlobalAgentInstructions({
        fileSystem,
        path,
        platform,
        environment: { HOME: root, USERPROFILE: root },
        homeDirectory: root,
      });
      assert.equal(result, formatGlobalAgentInstructions("a".repeat(GLOBAL_AGENTS_MD_MAX_BYTES)));
    }),
  );
});
