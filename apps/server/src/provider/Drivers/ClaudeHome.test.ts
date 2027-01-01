import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  prepareClaudeSharedAgentsSkillsRoot,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  // regression: #63619 Claude Code declares io.modelcontextprotocol/ui to MCP servers only with this set
  it.effect("launches Claude Code as an MCP Apps host", () =>
    Effect.gen(function* () {
      const environment = yield* mergeClaudeProcessEnvironment(
        { homePath: "", enabled: false },
        undefined,
        {},
      );
      expect(environment.CLAUDE_CODE_MCP_APPS_HOST).toBe("1");
    }),
  );

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t3-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );

  it.effect(
    "prepares a non-destructive ~/.agents/skills shim root for Claude and skips when already linked",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-shim-" });
        const userHome = path.join(tempDir, "home");
        const stateDir = path.join(tempDir, "state");
        const configDir = path.join(userHome, ".claude");
        const sharedSkills = path.join(userHome, ".agents", "skills");

        // Absent ~/.agents/skills -> undefined
        expect(
          yield* prepareClaudeSharedAgentsSkillsRoot({
            stateDir,
            configDirPath: configDir,
            environment: { HOME: userHome, USERPROFILE: userHome },
            platform,
            homeDirectory: userHome,
          }),
        ).toBeUndefined();

        // Present ~/.agents/skills -> shim root created with .claude/skills link, safe under concurrency
        yield* fileSystem.makeDirectory(sharedSkills, { recursive: true });
        const [shimRoot, concurrentShimRoot] = yield* Effect.all(
          [
            prepareClaudeSharedAgentsSkillsRoot({
              stateDir,
              configDirPath: configDir,
              environment: { HOME: userHome, USERPROFILE: userHome },
              platform,
              homeDirectory: userHome,
            }),
            prepareClaudeSharedAgentsSkillsRoot({
              stateDir,
              configDirPath: configDir,
              environment: { HOME: userHome, USERPROFILE: userHome },
              platform,
              homeDirectory: userHome,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(shimRoot).toBeDefined();
        expect(concurrentShimRoot).toBe(shimRoot);
        expect(yield* fileSystem.readLink(path.join(shimRoot!, ".claude", "skills"))).toBe(
          sharedSkills,
        );

        // Distinct user homes under the same stateDir get distinct shim roots without clobbering
        const secondHome = path.join(tempDir, "home-2");
        const secondSharedSkills = path.join(secondHome, ".agents", "skills");
        yield* fileSystem.makeDirectory(secondSharedSkills, { recursive: true });
        const secondShimRoot = yield* prepareClaudeSharedAgentsSkillsRoot({
          stateDir,
          configDirPath: path.join(secondHome, ".claude"),
          environment: { HOME: secondHome, USERPROFILE: secondHome },
          platform,
          homeDirectory: secondHome,
        });
        expect(secondShimRoot).toBeDefined();
        expect(secondShimRoot).not.toBe(shimRoot);
        expect(yield* fileSystem.readLink(path.join(secondShimRoot!, ".claude", "skills"))).toBe(
          secondSharedSkills,
        );
        expect(yield* fileSystem.readLink(path.join(shimRoot!, ".claude", "skills"))).toBe(
          sharedSkills,
        );

        // Skips when ~/.claude/skills already symlinks directly to ~/.agents/skills
        if (platform !== "win32") {
          yield* fileSystem.makeDirectory(configDir, { recursive: true });
          yield* fileSystem.symlink(sharedSkills, path.join(configDir, "skills"));
          expect(
            yield* prepareClaudeSharedAgentsSkillsRoot({
              stateDir,
              configDirPath: configDir,
              environment: { HOME: userHome, USERPROFILE: userHome },
              platform,
              homeDirectory: userHome,
            }),
          ).toBeUndefined();
        }
      }),
  );
});
