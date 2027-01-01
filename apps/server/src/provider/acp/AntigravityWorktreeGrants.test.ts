import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import {
  AntigravityWorktreeGrants,
  ensureAntigravityProfileWorktreeGrants,
  layer as antigravityWorktreeGrantsLayer,
  resolveWorkspaceGitCommonDirs,
  updateAntigravityConfigGrants,
} from "./AntigravityWorktreeGrants.ts";

const runGit = Effect.fn("test.runGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", [...args], {
          cwd,
          env: {
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
          extendEnv: true,
        }),
      );
      const [, stderr, exitCode] = yield* Effect.all(
        [
          Stream.runDrain(child.stdout),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        return yield* Effect.die(
          new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`),
        );
      }
    }),
  );
});

const createGitRepoWithCommit = Effect.fn("test.createGitRepoWithCommit")(function* (
  repoDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(repoDir, { recursive: true });
  yield* runGit(repoDir, ["init", "-q", "-b", "main"]);
  yield* fs.writeFileString(path.join(repoDir, "README.md"), "hello\n");
  yield* runGit(repoDir, ["add", "README.md"]);
  yield* runGit(repoDir, ["commit", "-q", "-m", "initial"]);
  return yield* fs.realPath(path.join(repoDir, ".git"));
});

const addGitWorktree = Effect.fn("test.addGitWorktree")(function* (
  repoDir: string,
  worktreeDir: string,
  branch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(worktreeDir), { recursive: true });
  yield* runGit(repoDir, ["worktree", "add", "-q", "-b", branch, worktreeDir]);
  return yield* fs.realPath(worktreeDir);
});

const removeGitWorktree = Effect.fn("test.removeGitWorktree")(function* (
  repoDir: string,
  worktreeDir: string,
) {
  yield* runGit(repoDir, ["worktree", "remove", "--force", worktreeDir]);
});

const readAllowList = Effect.fn("test.readAllowList")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const parsed = JSON.parse(yield* fs.readFileString(filePath)) as {
    userSettings?: { globalPermissionGrants?: { allow?: ReadonlyArray<string> } };
  };
  return parsed.userSettings?.globalPermissionGrants?.allow;
});

describe("AntigravityWorktreeGrants", () => {
  it.live(
    "resolves external common dir for absolute, relative, and subdirectory worktrees while skipping main checkouts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-single-" }),
        );
        const repoDir = path.join(root, "repo");
        const commonDir = yield* createGitRepoWithCommit(repoDir);
        const worktreeDir = yield* addGitWorktree(repoDir, path.join(root, "wt-1"), "feat/wt-1");
        const relativeWtDir = yield* addGitWorktree(
          repoDir,
          path.join(root, "wt-rel"),
          "feat/wt-rel",
        );
        // Rewrite gitfile to a relative gitdir so `git rev-parse --git-common-dir` returns a relative path.
        const relativeGitdir = path.relative(
          relativeWtDir,
          path.join(commonDir, "worktrees", "wt-rel"),
        );
        yield* fs.writeFileString(path.join(relativeWtDir, ".git"), `gitdir: ${relativeGitdir}\n`);
        const nestedSubdir = path.join(worktreeDir, "packages", "sub");
        yield* fs.makeDirectory(nestedSubdir, { recursive: true });

        expect(yield* resolveWorkspaceGitCommonDirs(repoDir)).toEqual([]);
        expect(yield* resolveWorkspaceGitCommonDirs(worktreeDir)).toEqual([commonDir]);
        expect(yield* resolveWorkspaceGitCommonDirs(relativeWtDir)).toEqual([commonDir]);
        expect(yield* resolveWorkspaceGitCommonDirs(nestedSubdir)).toEqual([commonDir]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "discovers nested git worktrees in multi-repo and root-worktree folders while ignoring clones and symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-multi-" }),
        );
        const repoA = path.join(root, "repos", "alpha");
        const repoB = path.join(root, "repos", "beta");
        const repoSymlinkTarget = path.join(root, "repos", "gamma");
        const commonA = yield* createGitRepoWithCommit(repoA);
        const commonB = yield* createGitRepoWithCommit(repoB);
        const commonGamma = yield* createGitRepoWithCommit(repoSymlinkTarget);

        const multiFolder = path.join(root, "task-folder");
        yield* fs.makeDirectory(multiFolder, { recursive: true });
        yield* addGitWorktree(repoA, path.join(multiFolder, "alpha"), "feat/multi");
        yield* addGitWorktree(repoB, path.join(multiFolder, "nested", "beta"), "feat/multi");
        // Local clone inside the multi-repo folder has its .git inside multiFolder and needs no grant.
        yield* createGitRepoWithCommit(path.join(multiFolder, "local-clone"));
        // Symlinked worktree directories and symlinked `.git` entries must not be granted.
        const outsideWt = yield* addGitWorktree(
          repoSymlinkTarget,
          path.join(root, "outside-gamma"),
          "feat/gamma",
        );
        yield* fs.symlink(outsideWt, path.join(multiFolder, "linked-gamma"));
        const symlinkedDotGitDir = path.join(multiFolder, "symlinked-dotgit");
        yield* fs.makeDirectory(symlinkedDotGitDir, { recursive: true });
        yield* fs.symlink(commonGamma, path.join(symlinkedDotGitDir, ".git"));

        expect(yield* resolveWorkspaceGitCommonDirs(multiFolder)).toEqual(
          [commonA, commonB].toSorted(),
        );

        // Root git worktree containing a direct nested git worktree (TaskFolder layout).
        const rootWt = yield* addGitWorktree(repoA, path.join(root, "root-wt"), "feat/root-wt");
        yield* addGitWorktree(repoB, path.join(rootWt, "nested-beta"), "feat/root-wt");
        expect(yield* resolveWorkspaceGitCommonDirs(rootWt)).toEqual([commonA, commonB].toSorted());
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "rejects crafted .git files, .git/commondir directories, symlinked worktree admin dirs, world-writable common dirs, and grant-syntax-breaking paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-security-" }),
        );
        const victimRepo = path.join(root, "victim");
        const victimCommon = yield* createGitRepoWithCommit(victimRepo);
        yield* addGitWorktree(victimRepo, path.join(root, "victim-legit-wt"), "feat/legit");

        // 1. Crafted `.git` file pointing directly to another repo's `.git` (gitDir === commonDir).
        const spoofDirect = path.join(root, "spoof-direct");
        yield* fs.makeDirectory(spoofDirect, { recursive: true });
        yield* fs.writeFileString(path.join(spoofDirect, ".git"), `gitdir: ${victimCommon}\n`);
        expect(yield* resolveWorkspaceGitCommonDirs(spoofDirect)).toEqual([]);

        // 2. Crafted `.git` file pointing to another repo's real worktree admin dir (fails bidirectional back-ref).
        const spoofWorktreeAdmin = path.join(root, "spoof-worktree-admin");
        yield* fs.makeDirectory(spoofWorktreeAdmin, { recursive: true });
        yield* fs.writeFileString(
          path.join(spoofWorktreeAdmin, ".git"),
          `gitdir: ${path.join(victimCommon, "worktrees", "victim-legit-wt")}\n`,
        );
        expect(yield* resolveWorkspaceGitCommonDirs(spoofWorktreeAdmin)).toEqual([]);

        // 3. Crafted `.git` directory containing `commondir` pointing to an external repo (root and subdir).
        const spoofCommonDir = path.join(root, "spoof-commondir");
        const spoofCommonSubdir = path.join(spoofCommonDir, "nested");
        yield* fs.makeDirectory(path.join(spoofCommonDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(spoofCommonSubdir, { recursive: true });
        yield* fs.writeFileString(
          path.join(spoofCommonDir, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );
        yield* fs.writeFileString(
          path.join(spoofCommonDir, ".git", "commondir"),
          `${victimCommon}\n`,
        );
        expect(yield* resolveWorkspaceGitCommonDirs(spoofCommonDir)).toEqual([]);
        expect(yield* resolveWorkspaceGitCommonDirs(spoofCommonSubdir)).toEqual([]);

        // 4. Symlink hop inside `<commonDir>/worktrees/`.
        const realAdminDir = path.join(root, "external-admin-dir");
        const symlinkWt = path.join(root, "symlink-wt");
        yield* fs.makeDirectory(realAdminDir, { recursive: true });
        yield* fs.makeDirectory(symlinkWt, { recursive: true });
        yield* fs.writeFileString(path.join(realAdminDir, "HEAD"), "ref: refs/heads/main\n");
        yield* fs.writeFileString(path.join(realAdminDir, "commondir"), `${victimCommon}\n`);
        yield* fs.writeFileString(
          path.join(realAdminDir, "gitdir"),
          `${path.join(symlinkWt, ".git")}\n`,
        );
        const symlinkedAdminEntry = path.join(victimCommon, "worktrees", "symlink-admin");
        yield* fs.symlink(realAdminDir, symlinkedAdminEntry);
        yield* fs.writeFileString(path.join(symlinkWt, ".git"), `gitdir: ${symlinkedAdminEntry}\n`);
        expect(yield* resolveWorkspaceGitCommonDirs(symlinkWt)).toEqual([]);

        // 4b. Nested admin dir at depth > 1 under `<commonDir>/worktrees/` must be rejected.
        const nestedAdminDir = path.join(victimCommon, "worktrees", "nested", "forged");
        const nestedForgedWt = path.join(root, "nested-forged-wt");
        yield* fs.makeDirectory(nestedAdminDir, { recursive: true });
        yield* fs.makeDirectory(nestedForgedWt, { recursive: true });
        yield* fs.writeFileString(path.join(nestedAdminDir, "HEAD"), "ref: refs/heads/main\n");
        yield* fs.writeFileString(path.join(nestedAdminDir, "commondir"), "../../..\n");
        yield* fs.writeFileString(
          path.join(nestedAdminDir, "gitdir"),
          `${path.join(nestedForgedWt, ".git")}\n`,
        );
        yield* fs.writeFileString(path.join(nestedForgedWt, ".git"), `gitdir: ${nestedAdminDir}\n`);
        expect(yield* resolveWorkspaceGitCommonDirs(nestedForgedWt)).toEqual([]);

        // 5. World-writable common dir (mode & 0o002 !== 0 on POSIX).
        const worldWritableRepo = path.join(root, "world-writable-repo");
        const worldWritableCommon = yield* createGitRepoWithCommit(worldWritableRepo);
        const worldWritableWt = yield* addGitWorktree(
          worldWritableRepo,
          path.join(root, "world-writable-wt"),
          "feat/world",
        );
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") {
          yield* fs.chmod(worldWritableCommon, 0o777);
          expect(yield* resolveWorkspaceGitCommonDirs(worldWritableWt)).toEqual([]);
          yield* fs.chmod(worldWritableCommon, 0o755);
        }

        // 6. Common dir containing `)` must never be granted or formatted into `read_file(...)`.
        const parenRepo = path.join(root, "evil),write_file(repo");
        yield* createGitRepoWithCommit(parenRepo);
        const parenWt = yield* addGitWorktree(parenRepo, path.join(root, "paren-wt"), "feat/paren");
        expect(yield* resolveWorkspaceGitCommonDirs(parenWt)).toEqual([]);
        const profileDir = path.join(root, "profile-security");
        yield* ensureAntigravityProfileWorktreeGrants({
          profileDirectory: profileDir,
          workspaceDir: parenWt,
        });
        expect(yield* fs.exists(path.join(profileDir, "config", "config.json"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "preserves existing keys, indentation, CRLF line endings, trailing newline, and symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-format-" }),
        );
        const realConfig = path.join(root, "shared", "config.json");
        const linkConfig = path.join(root, "profile", "config", "config.json");
        yield* fs.makeDirectory(path.dirname(realConfig), { recursive: true });
        yield* fs.makeDirectory(path.dirname(linkConfig), { recursive: true });

        const initial = [
          "{",
          '    "plugins": {',
          '        "swarm": {',
          '            "enabled": true',
          "        }",
          "    },",
          '    "userSettings": {',
          '        "theme": "dark",',
          '        "globalPermissionGrants": {',
          '            "allow": [',
          '                "write_file(/Users/test/.pub-cache)"',
          "            ],",
          '            "deny": []',
          "        }",
          "    }",
          "}",
        ].join("\r\n"); // intentionally no trailing newline, 4-space indent, CRLF
        yield* fs.writeFileString(realConfig, initial);
        yield* fs.symlink(realConfig, linkConfig);

        const result = yield* updateAntigravityConfigGrants({
          configPath: linkConfig,
          add: ["read_file(/repos/foo/.git)"],
          createIfMissing: true,
        });
        expect(result).toEqual({ added: ["read_file(/repos/foo/.git)"], removed: [] });
        expect(yield* fs.readLink(linkConfig)).toBe(realConfig);

        const updated = yield* fs.readFileString(realConfig);
        expect(updated.endsWith("\n")).toBe(false);
        expect(updated.includes("\r\n")).toBe(true);
        expect(updated).toContain('    "plugins": {');
        expect(updated).toContain('        "theme": "dark",');
        expect(updated).toContain('            "deny": []');

        const parsed = JSON.parse(updated) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual(["plugins", "userSettings"]);
        expect(yield* readAllowList(realConfig)).toEqual([
          "write_file(/Users/test/.pub-cache)",
          "read_file(/repos/foo/.git)",
        ]);

        // Idempotent second call is a no-op.
        const second = yield* updateAntigravityConfigGrants({
          configPath: linkConfig,
          add: ["read_file(/repos/foo/.git)"],
          createIfMissing: true,
        });
        expect(second).toEqual({ added: [], removed: [] });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("safely handles missing, empty, invalid, and non-standard config.json files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-edge-" });

      // Missing file with createIfMissing: false does not create it.
      const missingNoCreate = path.join(root, "missing-no-create", "config", "config.json");
      expect(
        yield* updateAntigravityConfigGrants({
          configPath: missingNoCreate,
          remove: ["read_file(/repos/foo/.git)"],
          createIfMissing: false,
        }),
      ).toEqual({ added: [], removed: [] });
      expect(yield* fs.exists(missingNoCreate)).toBe(false);

      // Missing file with createIfMissing: true creates valid JSON.
      const missingCreate = path.join(root, "missing-create", "config", "config.json");
      expect(
        yield* updateAntigravityConfigGrants({
          configPath: missingCreate,
          add: ["read_file(/repos/foo/.git)"],
          createIfMissing: true,
        }),
      ).toEqual({ added: ["read_file(/repos/foo/.git)"], removed: [] });
      expect(yield* readAllowList(missingCreate)).toEqual(["read_file(/repos/foo/.git)"]);

      // Empty 0-byte file with createIfMissing: true initializes cleanly.
      const emptyPath = path.join(root, "empty", "config", "config.json");
      yield* fs.makeDirectory(path.dirname(emptyPath), { recursive: true });
      yield* fs.writeFileString(emptyPath, "");
      expect(
        yield* updateAntigravityConfigGrants({
          configPath: emptyPath,
          add: ["read_file(/repos/empty/.git)"],
          createIfMissing: true,
        }),
      ).toEqual({ added: ["read_file(/repos/empty/.git)"], removed: [] });
      expect(yield* readAllowList(emptyPath)).toEqual(["read_file(/repos/empty/.git)"]);

      // Invalid JSON is skipped without overwriting or throwing.
      const invalidPath = path.join(root, "invalid", "config", "config.json");
      yield* fs.makeDirectory(path.dirname(invalidPath), { recursive: true });
      yield* fs.writeFileString(invalidPath, "{ not valid json");
      expect(
        yield* updateAntigravityConfigGrants({
          configPath: invalidPath,
          add: ["read_file(/repos/foo/.git)"],
          createIfMissing: true,
        }),
      ).toEqual({ added: [], removed: [] });
      expect(yield* fs.readFileString(invalidPath)).toBe("{ not valid json");

      // Non-standard JSON structure (allow is not an array) is skipped cleanly.
      const nonStandardPath = path.join(root, "non-standard", "config", "config.json");
      yield* fs.makeDirectory(path.dirname(nonStandardPath), { recursive: true });
      const nonStandardRaw = JSON.stringify({
        userSettings: { globalPermissionGrants: { allow: "all" } },
      });
      yield* fs.writeFileString(nonStandardPath, nonStandardRaw);
      expect(
        yield* updateAntigravityConfigGrants({
          configPath: nonStandardPath,
          add: ["read_file(/repos/foo/.git)"],
          createIfMissing: true,
        }),
      ).toEqual({ added: [], removed: [] });
      expect(yield* fs.readFileString(nonStandardPath)).toBe(nonStandardRaw);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("handles concurrent updates atomically without losing any grant", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-concurrent-" });
      const configPath = path.join(root, "config", "config.json");
      yield* fs.makeDirectory(path.dirname(configPath), { recursive: true });
      yield* fs.writeFileString(configPath, "{}\n");

      const grants = Array.from(
        { length: 12 },
        (_, index) => `read_file(/repos/repo-${index}/.git)`,
      );
      yield* Effect.forEach(
        grants,
        (grant) =>
          updateAntigravityConfigGrants({
            configPath,
            add: [grant],
            createIfMissing: true,
          }),
        { concurrency: "unbounded", discard: true },
      );

      expect((yield* readAllowList(configPath))?.toSorted()).toEqual(grants.toSorted());
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "grants and safely prunes across sibling worktrees, projects, threads, bare repos, and store errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-grants-service-" }),
        );
        const profileDir = path.join(config.stateDir, "providers", "antigravity", "instance-hash");
        const configPath = path.join(profileDir, "config", "config.json");
        yield* fs.makeDirectory(path.dirname(configPath), { recursive: true });
        yield* fs.writeFileString(
          configPath,
          `${JSON.stringify(
            {
              userSettings: {
                globalPermissionGrants: {
                  allow: ["read_file(/Users/test/Library/Android/sdk)"],
                },
              },
            },
            null,
            2,
          )}\n`,
        );

        const repoDir = path.join(root, "repo");
        const commonDir = yield* createGitRepoWithCommit(repoDir);
        const wt1 = yield* addGitWorktree(repoDir, path.join(root, "wt-1"), "feat/one");
        const wt2 = yield* addGitWorktree(repoDir, path.join(root, "wt-2"), "feat/two");
        const grant = `read_file(${commonDir})`;

        // Bare repository with a linked worktree (verifies safe.bareRepository=explicit pruning).
        const bareDir = path.join(root, "bare.git");
        yield* runGit(root, ["clone", "--bare", "-q", repoDir, bareDir]);
        const bareCommonDir = yield* fs.realPath(bareDir);
        const bareWt = yield* addGitWorktree(
          bareCommonDir,
          path.join(root, "bare-wt"),
          "feat/bare",
        );
        const bareGrant = `read_file(${bareCommonDir})`;

        let activeProjects: ReadonlyArray<{ workspaceRoot: string }> = [{ workspaceRoot: repoDir }];
        let activeThreads: ReadonlyArray<{ threadId: ThreadId; worktreePath: string }> = [];
        let failStoreRead = false;

        const serviceLayer = antigravityWorktreeGrantsLayer.pipe(
          Layer.provide(
            Layer.succeed(ProjectStore.ProjectStoreV2, {
              listShells: () =>
                failStoreRead
                  ? Effect.fail("store unavailable")
                  : Effect.succeed(
                      activeProjects.map((entry, idx) => ({
                        id: ProjectId.make(`project-${idx}`),
                        title: `Project ${idx}`,
                        workspaceRoot: entry.workspaceRoot,
                        repositoryIdentity: null,
                        faviconPath: null,
                        defaultModelSelection: null,
                        defaultThreadEnvMode: "local",
                        autoPull: false,
                        projectIcon: null,
                        scripts: [],
                        trackedFolders: [],
                        pinnedAt: null,
                        archivedAt: null,
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                      })),
                    ),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          ),
          Layer.provide(
            Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, {
              getThreadWorktreePaths: () =>
                failStoreRead ? Effect.fail("store unavailable") : Effect.succeed(activeThreads),
            } as unknown as ProjectionStoreV2.ProjectionStoreV2["Service"]),
          ),
        );

        yield* Effect.gen(function* () {
          const grants = yield* AntigravityWorktreeGrants;
          yield* grants.ensureForWorktree(wt1);
          yield* grants.ensureForWorktree(bareWt);
          expect(yield* readAllowList(configPath)).toEqual([
            "read_file(/Users/test/Library/Android/sdk)",
            grant,
            bareGrant,
          ]);

          // Remove wt1 while sibling wt2 exists -> keep grant even if project list is empty.
          activeProjects = [];
          const wt1CommonDirs = yield* grants.resolveCommonDirsForDirectory(wt1);
          yield* removeGitWorktree(repoDir, wt1);
          yield* grants.pruneIfUnused(wt1CommonDirs);
          expect(yield* readAllowList(configPath)).toContain(grant);

          // Remove wt2 while project is active -> keep grant.
          activeProjects = [{ workspaceRoot: repoDir }];
          const wt2CommonDirs = yield* grants.resolveCommonDirsForDirectory(wt2);
          yield* removeGitWorktree(repoDir, wt2);
          yield* grants.pruneIfUnused(wt2CommonDirs);
          expect(yield* readAllowList(configPath)).toContain(grant);

          // Remove project while an active thread still references the repo -> keep grant.
          activeProjects = [];
          activeThreads = [{ threadId: ThreadId.make("thread-1"), worktreePath: repoDir }];
          yield* grants.pruneForDirectory(repoDir);
          expect(yield* readAllowList(configPath)).toContain(grant);

          // Store read failure must fail safe and keep grant.
          activeThreads = [];
          failStoreRead = true;
          yield* grants.pruneForDirectory(repoDir);
          expect(yield* readAllowList(configPath)).toContain(grant);

          // Store healthy and no remaining projects/threads/worktrees -> prune repo grant, keep manual + bare grants.
          failStoreRead = false;
          yield* grants.pruneForDirectory(repoDir);
          expect(yield* readAllowList(configPath)).toEqual([
            "read_file(/Users/test/Library/Android/sdk)",
            bareGrant,
          ]);

          // Remove bare repo's last worktree and prune bare repo project -> bare grant is pruned.
          yield* removeGitWorktree(bareCommonDir, bareWt);
          yield* grants.pruneForDirectory(bareCommonDir);
          expect(yield* readAllowList(configPath)).toEqual([
            "read_file(/Users/test/Library/Android/sdk)",
          ]);
        }).pipe(Effect.provide(serviceLayer));

        // Verify profile-level helper directly.
        const wtAgain = yield* addGitWorktree(repoDir, path.join(root, "wt-again"), "feat/again");
        yield* ensureAntigravityProfileWorktreeGrants({
          profileDirectory: profileDir,
          workspaceDir: wtAgain,
        });
        expect(yield* readAllowList(configPath)).toEqual([
          "read_file(/Users/test/Library/Android/sdk)",
          grant,
        ]);
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-ag-grants-config-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
