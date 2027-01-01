import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  claudeSharedAgentsSkillsDenyRules,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  makeClaudeSharedAgentsSkillsWriteGuard,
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
    "prepares a locked, clean ~/.agents/skills shim root for Claude and skips when already linked",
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
        const lockedRoots: Array<string> = [];
        yield* Effect.addFinalizer(() =>
          platform === "win32"
            ? Effect.void
            : Effect.forEach(
                lockedRoots,
                (root) =>
                  fileSystem
                    .chmod(root, 0o700)
                    .pipe(
                      Effect.andThen(fileSystem.chmod(path.join(root, ".claude"), 0o700)),
                      Effect.ignore,
                    ),
                { discard: true },
              ),
        );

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
        const [shim, concurrentShim] = yield* Effect.all(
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
        expect(shim).toBeDefined();
        expect(concurrentShim).toEqual(shim);
        const shimRoot = shim!.shimRoot;
        lockedRoots.push(shimRoot);
        expect(yield* fileSystem.readLink(path.join(shimRoot, ".claude", "skills"))).toBe(
          sharedSkills,
        );
        expect(shim!.sharedSkillsDir).toBe(path.resolve(sharedSkills));
        expect(shim!.sharedSkillsRealPath).toBe(yield* fileSystem.realPath(sharedSkills));

        if (platform !== "win32") {
          expect((yield* fileSystem.lstat(shimRoot)).mode & 0o777).toBe(0o500);
          expect((yield* fileSystem.lstat(path.join(shimRoot, ".claude"))).mode & 0o777).toBe(
            0o500,
          );

          // Unexpected entries dropped into <shimRoot> or <shimRoot>/.claude are swept and re-locked.
          yield* fileSystem.chmod(shimRoot, 0o700);
          yield* fileSystem.chmod(path.join(shimRoot, ".claude"), 0o700);
          yield* fileSystem.writeFileString(path.join(shimRoot, "CLAUDE.md"), "injected");
          yield* fileSystem.writeFileString(
            path.join(shimRoot, ".claude", "settings.json"),
            '{"hooks":{}}',
          );
          const cleaned = yield* prepareClaudeSharedAgentsSkillsRoot({
            stateDir,
            configDirPath: configDir,
            environment: { HOME: userHome, USERPROFILE: userHome },
            platform,
            homeDirectory: userHome,
          });
          expect(cleaned?.shimRoot).toBe(shimRoot);
          expect(yield* fileSystem.readDirectory(shimRoot)).toEqual([".claude"]);
          expect(yield* fileSystem.readDirectory(path.join(shimRoot, ".claude"))).toEqual([
            "skills",
          ]);
          expect((yield* fileSystem.lstat(shimRoot)).mode & 0o777).toBe(0o500);
          expect((yield* fileSystem.lstat(path.join(shimRoot, ".claude"))).mode & 0o777).toBe(
            0o500,
          );
        }

        // Distinct user homes under the same stateDir get distinct shim roots without clobbering
        const secondHome = path.join(tempDir, "home-2");
        const secondSharedSkills = path.join(secondHome, ".agents", "skills");
        yield* fileSystem.makeDirectory(secondSharedSkills, { recursive: true });
        const secondShim = yield* prepareClaudeSharedAgentsSkillsRoot({
          stateDir,
          configDirPath: path.join(secondHome, ".claude"),
          environment: { HOME: secondHome, USERPROFILE: secondHome },
          platform,
          homeDirectory: secondHome,
        });
        expect(secondShim).toBeDefined();
        lockedRoots.push(secondShim!.shimRoot);
        expect(secondShim!.shimRoot).not.toBe(shimRoot);
        expect(
          yield* fileSystem.readLink(path.join(secondShim!.shimRoot, ".claude", "skills")),
        ).toBe(secondSharedSkills);
        expect(yield* fileSystem.readLink(path.join(shimRoot, ".claude", "skills"))).toBe(
          sharedSkills,
        );

        // Rejects a symlinked .claude directory inside shimRoot instead of traversing it
        if (platform !== "win32") {
          const thirdHome = path.join(tempDir, "home-3");
          const thirdSharedSkills = path.join(thirdHome, ".agents", "skills");
          const decoyDir = path.join(tempDir, "decoy");
          yield* fileSystem.makeDirectory(thirdSharedSkills, { recursive: true });
          yield* fileSystem.makeDirectory(decoyDir, { recursive: true });
          const thirdShim = yield* prepareClaudeSharedAgentsSkillsRoot({
            stateDir,
            configDirPath: path.join(thirdHome, ".claude"),
            environment: { HOME: thirdHome, USERPROFILE: thirdHome },
            platform,
            homeDirectory: thirdHome,
          });
          expect(thirdShim).toBeDefined();
          lockedRoots.push(thirdShim!.shimRoot);
          yield* fileSystem.chmod(thirdShim!.shimRoot, 0o700);
          yield* fileSystem.chmod(path.join(thirdShim!.shimRoot, ".claude"), 0o700);
          yield* fileSystem.remove(path.join(thirdShim!.shimRoot, ".claude"), { recursive: true });
          yield* fileSystem.symlink(decoyDir, path.join(thirdShim!.shimRoot, ".claude"));
          expect(
            yield* prepareClaudeSharedAgentsSkillsRoot({
              stateDir,
              configDirPath: path.join(thirdHome, ".claude"),
              environment: { HOME: thirdHome, USERPROFILE: thirdHome },
              platform,
              homeDirectory: thirdHome,
            }),
          ).toBeUndefined();
          yield* fileSystem.remove(path.join(thirdShim!.shimRoot, ".claude"));
        }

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

  it.effect(
    "builds deny rules and a PreToolUse write guard for Claude's ~/.agents/skills shim",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-guard-" });
        const userHome = path.join(tempDir, "home");
        const workspace = path.join(tempDir, "workspace");
        const sharedSkills = path.join(userHome, ".agents", "skills");
        const shimRoot = path.join(tempDir, "state", "providers", "claude", "agents-skills", "abc");
        yield* fileSystem.makeDirectory(sharedSkills, { recursive: true });
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* fileSystem.makeDirectory(shimRoot, { recursive: true });

        const shim = {
          shimRoot,
          shimRootRealPath: yield* fileSystem.realPath(shimRoot),
          sharedSkillsDir: sharedSkills,
          sharedSkillsRealPath: yield* fileSystem.realPath(sharedSkills),
        };

        const posixRules = claudeSharedAgentsSkillsDenyRules(
          {
            shimRoot: "/state/shim",
            shimRootRealPath: "/state/shim",
            sharedSkillsDir: "/home/u/.agents/skills",
            sharedSkillsRealPath: "/real/home/u/.agents/skills",
          },
          "darwin",
        );
        expect(posixRules).toEqual([
          "Edit(//state/shim/**)",
          "Write(//state/shim/**)",
          "NotebookEdit(//state/shim/**)",
          "Edit(//home/u/.agents/skills/**)",
          "Write(//home/u/.agents/skills/**)",
          "NotebookEdit(//home/u/.agents/skills/**)",
          "Edit(//real/home/u/.agents/skills/**)",
          "Write(//real/home/u/.agents/skills/**)",
          "NotebookEdit(//real/home/u/.agents/skills/**)",
        ]);

        const winRules = claudeSharedAgentsSkillsDenyRules(
          {
            shimRoot: "\\\\?\\C:\\state\\shim",
            shimRootRealPath: "C:\\state\\shim",
            sharedSkillsDir: "C:\\Users\\u\\.agents\\skills",
            sharedSkillsRealPath: "\\\\server\\share\\.agents\\skills",
          },
          "win32",
        );
        expect(winRules).toContain("Write(//c/state/shim/**)");
        expect(winRules).toContain("Edit(//c/Users/u/.agents/skills/**)");
        expect(winRules).toContain("NotebookEdit(//c/Users/u/.agents/skills/**)");
        // UNC paths and paths with `)` are omitted from declarative rules (enforced by PreToolUse).
        expect(winRules.some((rule) => rule.includes("server/share"))).toBe(false);
        expect(
          claudeSharedAgentsSkillsDenyRules(
            {
              shimRoot: "/Users/Alice (Work)/.agents/skills",
              shimRootRealPath: "/Users/Alice (Work)/.agents/skills",
              sharedSkillsDir: "/Users/Alice (Work)/.agents/skills",
              sharedSkillsRealPath: "/Users/Alice (Work)/.agents/skills",
            },
            "darwin",
          ),
        ).toEqual([]);

        const guard = makeClaudeSharedAgentsSkillsWriteGuard({
          shim,
          cwd: workspace,
          environment: { HOME: userHome, USERPROFILE: userHome },
          platform,
        });
        const invoke = (tool_name: string, tool_input: Record<string, unknown>) =>
          Effect.promise(() =>
            guard(
              {
                hook_event_name: "PreToolUse",
                session_id: "s1",
                transcript_path: "",
                cwd: workspace,
                tool_name,
                tool_input,
                tool_use_id: "tu1",
              },
              "tu1",
              { signal: new AbortController().signal },
            ),
          );

        // Direct writes to shimRoot and ~/.agents/skills (Edit, Write, NotebookEdit) are denied
        for (const [tool, input] of [
          ["Write", { file_path: path.join(shimRoot, "CLAUDE.md") }],
          ["Edit", { file_path: path.join(sharedSkills, "evil", "SKILL.md") }],
          ["NotebookEdit", { notebook_path: path.join(sharedSkills, "nb.ipynb") }],
          ["Write", { file_path: "~/.agents/skills/evil/SKILL.md" }],
          [
            "Edit",
            { file_path: path.relative(workspace, path.join(sharedSkills, "evil", "SKILL.md")) },
          ],
        ] as const) {
          const result = yield* invoke(tool, input);
          expect(result).toMatchObject({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
            },
          });
        }

        // Symlinks inside workspace resolving into ~/.agents/skills are denied for existing,
        // dangling file, dangling directory, and symlink-loop targets.
        if (platform !== "win32") {
          const linkInWorkspace = path.join(workspace, "skills-link");
          yield* fileSystem.symlink(sharedSkills, linkInWorkspace);
          const danglingFileLink = path.join(workspace, "dangling-out.md");
          yield* fileSystem.symlink(path.join(sharedSkills, "evil.md"), danglingFileLink);
          const danglingDirLink = path.join(workspace, "dangling-dir");
          yield* fileSystem.symlink(path.join(sharedSkills, "new-skill"), danglingDirLink);
          const loopA = path.join(workspace, "loop-a");
          const loopB = path.join(workspace, "loop-b");
          yield* fileSystem.symlink(loopB, loopA);
          yield* fileSystem.symlink(loopA, loopB);

          for (const target of [
            path.join(linkInWorkspace, "new-skill", "SKILL.md"),
            danglingFileLink,
            path.join(danglingDirLink, "SKILL.md"),
            loopA,
          ]) {
            const result = yield* invoke("Write", { file_path: target });
            expect(result).toMatchObject({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
              },
            });
          }
        }

        // Normal workspace writes and read-only tools are unaffected
        expect(
          yield* invoke("Write", { file_path: path.join(workspace, "src", "app.ts") }),
        ).toEqual({});
        expect(
          yield* invoke("Read", { file_path: path.join(sharedSkills, "a", "SKILL.md") }),
        ).toEqual({});
      }),
  );
});
