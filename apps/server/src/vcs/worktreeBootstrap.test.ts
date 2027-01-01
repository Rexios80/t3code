// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git directly and inspect files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import {
  makeWorktreeBootstrapper,
  parsePubWorkspaceMembers,
  rewritePathPrefixes,
  usesFlutterSdk,
} from "./worktreeBootstrap.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-bootstrap-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).replace(/\r?\n$/u, "");

const initRepo = (
  dir: string,
  files: Record<string, string> = { "README.md": "# repo\n" },
): void => {
  NodeFS.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = NodePath.join(dir, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
    NodeFS.writeFileSync(fullPath, content, "utf8");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "initial"]);
};

const makeStubExecute =
  (
    handler?: (input: GitVcsDriver.ExecuteGitInput) => { exitCode: number; stdout?: string },
  ): GitVcsDriver.GitVcsDriver["Service"]["execute"] =>
  (input) =>
    Effect.sync(() => {
      const res = handler?.(input) ?? { exitCode: 1, stdout: "" };
      return {
        exitCode: ChildProcessSpawner.ExitCode(res.exitCode),
        stdout: res.stdout ?? "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    });

const writeFakeCli = (
  platform: NodeJS.Platform,
  binDir: string,
  name: string,
  logPath: string,
  options?: {
    readonly exitCode?: number;
    readonly sleepSeconds?: number;
    readonly logIgnorePnpmfileEnv?: boolean;
  },
): string => {
  NodeFS.mkdirSync(binDir, { recursive: true });
  const exitCode = options?.exitCode ?? 0;
  if (platform === "win32") {
    const scriptPath = NodePath.join(binDir, `${name}.cmd`);
    const envSuffix = options?.logIgnorePnpmfileEnv
      ? "^|%npm_config_ignore_pnpmfile%^|%pnpm_config_ignore_pnpmfile%"
      : "";
    const lines = [
      "@echo off",
      `echo ${name}^|%CD%^|%*${envSuffix}>>"${logPath}"`,
      ...(options?.sleepSeconds ? [`ping -n ${options.sleepSeconds + 1} 127.0.0.1 >nul`] : []),
      `exit /b ${exitCode}`,
    ];
    NodeFS.writeFileSync(scriptPath, `${lines.join("\r\n")}\r\n`);
    return scriptPath;
  }
  const scriptPath = NodePath.join(binDir, name);
  const logCmd = options?.logIgnorePnpmfileEnv
    ? `printf '%s|%s|%s|%s|%s\\n' "${name}" "$PWD" "$*" "$npm_config_ignore_pnpmfile" "$pnpm_config_ignore_pnpmfile" >> "${logPath}"`
    : `printf '%s|%s|%s\\n' "${name}" "$PWD" "$*" >> "${logPath}"`;
  const lines = [
    "#!/bin/sh",
    logCmd,
    ...(options?.sleepSeconds ? [`exec sleep ${options.sleepSeconds}`] : []),
    `exit ${exitCode}`,
  ];
  NodeFS.writeFileSync(scriptPath, `${lines.join("\n")}\n`, { mode: 0o755 });
  return scriptPath;
};

describe("worktreeBootstrap helpers", () => {
  it("detects flutter sdk dependencies while ignoring YAML comments", () => {
    assert.isTrue(usesFlutterSdk("name: app\ndependencies:\n  flutter:\n    sdk: flutter\n"));
    assert.isFalse(
      usesFlutterSdk("name: pkg\n# dependencies:\n#   flutter:\n#     sdk: flutter\n"),
    );
    assert.isFalse(usesFlutterSdk("name: cli\ndependencies:\n  path: ^1.9.0\n"));
  });

  it("parses Dart pub workspace member paths from block and flow lists", () => {
    const block = [
      "name: mono",
      "workspace:",
      "  - packages/core",
      '  - "apps/mobile" # app',
      "  - 'packages/ui'",
      "dependencies:",
      "  meta: ^1.0.0",
    ].join("\n");
    assert.deepStrictEqual(parsePubWorkspaceMembers(block), [
      "packages/core",
      "apps/mobile",
      "packages/ui",
    ]);
    assert.deepStrictEqual(parsePubWorkspaceMembers('workspace: [a, "b/c"]\n'), ["a", "b/c"]);
  });

  it("rewrites path prefixes in a single pass without prefix collisions or $ expansion", () => {
    const input = [
      '{"path":"/private/tmp/repo/build/ios/SourcePackages/checkouts/a",',
      '"raw":"/tmp/repo/build/ios/SourcePackages/checkouts/b",',
      '"sibling":"/private/tmp/repo-shared/Package.swift"}',
    ].join("\n");
    const rewritten = rewritePathPrefixes(
      input,
      ["/private/tmp/repo", "/tmp/repo"],
      "/private/tmp/repo-wt/$&",
    );
    assert.include(rewritten, '"/private/tmp/repo-wt/$&/build/ios/SourcePackages/checkouts/a"');
    assert.include(rewritten, '"/private/tmp/repo-wt/$&/build/ios/SourcePackages/checkouts/b"');
    assert.include(rewritten, '"/private/tmp/repo-shared/Package.swift"');
  });
});

describe("worktreeBootstrap", () => {
  it.layer(layerTest)((it) => {
    it.effect(
      "copies gitignored .env and untracked .agents/ via GitVcsDriverCore.createWorktree",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-env-" });
          const repo = NodePath.join(root, "repo");
          initRepo(repo, {
            "README.md": "# test\n",
            ".gitignore": ".env\n",
          });

          NodeFS.writeFileSync(NodePath.join(repo, ".env"), "API_KEY=secret\n", { mode: 0o600 });
          NodeFS.mkdirSync(NodePath.join(repo, ".agents", "skills", "demo"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(repo, ".agents", "skills", "demo", "SKILL.md"),
            "# Demo Skill\n",
          );
          if (symlinksSupported) {
            NodeFS.symlinkSync(
              "skills/demo/SKILL.md",
              NodePath.join(repo, ".agents", "linked-skill.md"),
            );
          }
          // Seed exclude without trailing newline to verify clean appending.
          const excludePath = NodePath.join(repo, ".git", "info", "exclude");
          NodeFS.writeFileSync(excludePath, "*.log");

          const driver = yield* makeGitVcsDriverCore();
          const worktreePath = NodePath.join(root, "wt-1");
          yield* driver.createWorktree({
            cwd: repo,
            refName: "main",
            newRefName: "feature/bootstrap",
            path: worktreePath,
          });

          const hostPlatform = yield* HostProcess.Platform;
          const copiedEnvPath = NodePath.join(worktreePath, ".env");
          assert.strictEqual(NodeFS.readFileSync(copiedEnvPath, "utf8"), "API_KEY=secret\n");
          if (hostPlatform !== "win32") {
            assert.strictEqual(NodeFS.statSync(copiedEnvPath).mode & 0o777, 0o600);
          }

          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(worktreePath, ".agents", "skills", "demo", "SKILL.md"),
              "utf8",
            ),
            "# Demo Skill\n",
          );
          if (symlinksSupported) {
            const linkStat = NodeFS.lstatSync(
              NodePath.join(worktreePath, ".agents", "linked-skill.md"),
            );
            assert.isTrue(linkStat.isSymbolicLink());
            assert.strictEqual(
              NodeFS.readlinkSync(NodePath.join(worktreePath, ".agents", "linked-skill.md")),
              "skills/demo/SKILL.md",
            );
          }

          assert.strictEqual(NodeFS.readFileSync(excludePath, "utf8"), "*.log\n/.agents/\n");
          assert.strictEqual(git(worktreePath, ["status", "--porcelain"]), "");

          // Second worktree does not duplicate /.agents/ in info/exclude.
          const worktreePath2 = NodePath.join(root, "wt-2");
          yield* driver.createWorktree({
            cwd: repo,
            refName: "main",
            newRefName: "feature/bootstrap-2",
            path: worktreePath2,
          });
          const matches =
            NodeFS.readFileSync(excludePath, "utf8").match(/^\/?\.agents\/?$/gm) ?? [];
          assert.strictEqual(matches.length, 1);
        }),
    );

    it.effect(
      "skips non-gitignored/tracked .env, tracked-in-parent .agents/, and symlinked .agents",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-skip-" });

          // 1. Repo where main tracks .agents/, branching from older commit without .agents/
          const trackedRepo = NodePath.join(root, "tracked-repo");
          initRepo(trackedRepo, {
            "README.md": "# v1\n",
            ".env": "COMMITTED=1\n",
          });
          const olderSha = git(trackedRepo, ["rev-parse", "HEAD"]);
          NodeFS.mkdirSync(NodePath.join(trackedRepo, ".agents", "skills"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(trackedRepo, ".agents", "skills", "SKILL.md"),
            "# Tracked\n",
          );
          git(trackedRepo, ["add", ".agents"]);
          git(trackedRepo, ["commit", "-qm", "track agents"]);
          NodeFS.writeFileSync(NodePath.join(trackedRepo, ".env"), "LOCAL_EDIT=1\n");

          const excludePath = NodePath.join(trackedRepo, ".git", "info", "exclude");
          const excludeBefore = NodeFS.readFileSync(excludePath, "utf8");

          const driver = yield* makeGitVcsDriverCore();
          const olderWt = NodePath.join(root, "wt-older");
          yield* driver.createWorktree({
            cwd: trackedRepo,
            refName: olderSha,
            newRefName: "feature/older",
            path: olderWt,
          });

          // Committed .env in worktree is preserved, not overwritten by parent edit.
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(olderWt, ".env"), "utf8"),
            "COMMITTED=1\n",
          );
          // .agents/ tracked on parent main is neither copied nor added to info/exclude.
          assert.isFalse(NodeFS.existsSync(NodePath.join(olderWt, ".agents")));
          assert.strictEqual(NodeFS.readFileSync(excludePath, "utf8"), excludeBefore);

          // 2. Non-gitignored .env, symlinked .env, and symlinked .agents/ in parent are skipped.
          const symRepo = NodePath.join(root, "sym-repo");
          initRepo(symRepo, { "README.md": "# sym\n" });
          NodeFS.writeFileSync(NodePath.join(symRepo, ".env"), "UNIGNORED=1\n");
          if (symlinksSupported) {
            const externalAgents = NodePath.join(root, "external-agents");
            NodeFS.mkdirSync(externalAgents, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(externalAgents, "AGENTS.md"), "# External\n");
            NodeFS.symlinkSync(externalAgents, NodePath.join(symRepo, ".agents"));
          }
          const symWt = NodePath.join(root, "wt-sym");
          yield* driver.createWorktree({
            cwd: symRepo,
            refName: "main",
            newRefName: "feature/sym",
            path: symWt,
          });
          assert.isFalse(NodeFS.existsSync(NodePath.join(symWt, ".env")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(symWt, ".agents")));

          // 3. Symlinked gitignored .env in parent is skipped so external files are never copied.
          if (symlinksSupported) {
            const envSymRepo = NodePath.join(root, "env-sym-repo");
            initRepo(envSymRepo, { "README.md": "# env-sym\n", ".gitignore": ".env\n" });
            const outsideSecret = NodePath.join(root, "outside-secret.txt");
            NodeFS.writeFileSync(outsideSecret, "TOP_SECRET=1\n");
            NodeFS.symlinkSync(outsideSecret, NodePath.join(envSymRepo, ".env"));
            const envSymWt = NodePath.join(root, "wt-env-sym");
            yield* driver.createWorktree({
              cwd: envSymRepo,
              refName: "main",
              newRefName: "feature/env-sym",
              path: envSymWt,
            });
            assert.isFalse(NodeFS.existsSync(NodePath.join(envSymWt, ".env")));
          }

          // 4. Parent-tracked .env (force-added despite .gitignore) is skipped when branching off an older commit without .env.
          const trackedEnvRepo = NodePath.join(root, "tracked-env-repo");
          initRepo(trackedEnvRepo, { "README.md": "# v1\n", ".gitignore": ".env\n" });
          const beforeTrackedEnvSha = git(trackedEnvRepo, ["rev-parse", "HEAD"]);
          NodeFS.writeFileSync(NodePath.join(trackedEnvRepo, ".env"), "FORCE_TRACKED=1\n");
          git(trackedEnvRepo, ["add", "-f", ".env"]);
          git(trackedEnvRepo, ["commit", "-qm", "track env"]);
          const olderEnvWt = NodePath.join(root, "wt-older-env");
          yield* driver.createWorktree({
            cwd: trackedEnvRepo,
            refName: beforeTrackedEnvSha,
            newRefName: "feature/older-env",
            path: olderEnvWt,
          });
          assert.isFalse(NodeFS.existsSync(NodePath.join(olderEnvWt, ".env")));
        }),
    );

    it.effect(
      "copies from repo root for tracked subfolders and defers bootstrapping for createWorktreeAhead",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-sub-" });
          const repo = NodePath.join(root, "monorepo");
          initRepo(repo, {
            ".gitignore": ".env\n.agents/\n",
            "packages/app/index.ts": "export const ok = true;\n",
          });
          NodeFS.writeFileSync(NodePath.join(repo, ".env"), "ROOT_ENV=1\n");
          NodeFS.mkdirSync(NodePath.join(repo, ".agents"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(repo, ".agents", "AGENTS.md"), "# Root agents\n");
          const excludePath = NodePath.join(repo, ".git", "info", "exclude");
          const excludeBefore = NodeFS.readFileSync(excludePath, "utf8");

          const driver = yield* makeGitVcsDriverCore();
          const subWt = NodePath.join(root, "wt-sub");
          yield* driver.createWorktree({
            cwd: NodePath.join(repo, "packages", "app"),
            refName: "main",
            newRefName: "feature/sub",
            path: subWt,
          });

          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(subWt, ".env"), "utf8"),
            "ROOT_ENV=1\n",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(subWt, ".agents", "AGENTS.md"), "utf8"),
            "# Root agents\n",
          );
          // .agents/ is already in .gitignore, so info/exclude was not touched.
          assert.strictEqual(NodeFS.readFileSync(excludePath, "utf8"), excludeBefore);

          // Early worktree created ahead must stay clean until claimed by a real createWorktree.
          const aheadFiber = yield* Effect.forkChild(
            driver.createWorktree({ cwd: repo, refName: "main", path: null, ahead: true }),
          );
          // Claiming via createWorktree with path: null moves the early worktree (or creates a new one).
          const claimed = yield* driver.createWorktree({
            cwd: repo,
            refName: "main",
            newRefName: "feature/claimed",
            path: null,
          });
          yield* Fiber.interrupt(aheadFiber);
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(claimed.worktree.path, ".env"), "utf8"),
            "ROOT_ENV=1\n",
          );
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(claimed.worktree.path, ".agents", "AGENTS.md"),
              "utf8",
            ),
            "# Root agents\n",
          );
        }),
    );

    it.effect("clones SourcePackages, preserves binaries, and blocks symlink traversal", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-spm-" });
        const parentRepo = NodePath.join(root, "parent");
        const worktreeDir = NodePath.join(root, "worktree");
        initRepo(parentRepo, {
          "README.md": "# ios\n",
          "example/README.md": "# example\n",
          "escaped/README.md": "# escaped\n",
          "sym-src/README.md": "# sym-src\n",
          ".gitignore": "build/\n",
        });
        git(parentRepo, ["worktree", "add", "-b", "feature/spm", worktreeDir, "main"]);

        const realParent = NodeFS.realpathSync(parentRepo);
        const realWorktree = NodeFS.realpathSync(worktreeDir);
        const binaryBytes = Buffer.from([0x00, 0xff, 0x01, ...Buffer.from(realParent), 0x00, 0xfe]);

        for (const base of [parentRepo, NodePath.join(parentRepo, "example")]) {
          const spm = NodePath.join(base, "build", "ios", "SourcePackages");
          const checkoutGit = NodePath.join(spm, "checkouts", "swift-pkg", ".git");
          NodeFS.mkdirSync(NodePath.join(checkoutGit, "objects", "info"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(spm, "workspace-state.json"),
            JSON.stringify({
              path: `${realParent}/build/ios/SourcePackages/checkouts/swift-pkg`,
              sibling: `${realParent}-shared/Package.swift`,
            }),
          );
          NodeFS.writeFileSync(
            NodePath.join(checkoutGit, "config"),
            `[remote "origin"]\n\turl = ${realParent}/build/ios/SourcePackages/repositories/swift-pkg\n`,
          );
          NodeFS.writeFileSync(
            NodePath.join(checkoutGit, "objects", "info", "alternates"),
            `${realParent}/build/ios/SourcePackages/repositories/swift-pkg/objects\n`,
          );
          NodeFS.writeFileSync(NodePath.join(spm, "artifact.bin"), binaryBytes);
        }

        // Nested separate git repo should NOT be cloned by outer repo's bootstrap.
        const nestedRepo = NodePath.join(parentRepo, "nested-repo");
        initRepo(nestedRepo, { "README.md": "# nested\n" });
        const nestedSpm = NodePath.join(nestedRepo, "build", "ios", "SourcePackages");
        NodeFS.mkdirSync(nestedSpm, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(nestedSpm, "workspace-state.json"), "{}");
        NodeFS.mkdirSync(NodePath.join(worktreeDir, "nested-repo"), { recursive: true });

        // Symlinked dstParent and symlinked srcSpm must both be rejected without mutating outside targets.
        const outsideTarget = NodePath.join(root, "outside");
        NodeFS.mkdirSync(outsideTarget, { recursive: true });
        const outsideSecret = NodePath.join(outsideTarget, "secret.json");
        NodeFS.writeFileSync(outsideSecret, `${realParent}/must-not-change`);
        if (symlinksSupported) {
          const escapedSrcSpm = NodePath.join(
            parentRepo,
            "escaped",
            "build",
            "ios",
            "SourcePackages",
          );
          NodeFS.mkdirSync(escapedSrcSpm, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(escapedSrcSpm, "workspace-state.json"),
            `${realParent}/escaped`,
          );
          // Destination `escaped/build` points outside worktree -> must be skipped.
          NodeFS.symlinkSync(outsideTarget, NodePath.join(worktreeDir, "escaped", "build"));
          // Source `sym-src/build/ios/SourcePackages` is itself a symlink -> must not clone/mutate target.
          const externalSpm = NodePath.join(outsideTarget, "shared-spm");
          NodeFS.mkdirSync(externalSpm, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(externalSpm, "workspace-state.json"),
            `${realParent}/shared-spm`,
          );
          NodeFS.mkdirSync(NodePath.join(parentRepo, "sym-src", "build", "ios"), {
            recursive: true,
          });
          NodeFS.symlinkSync(
            externalSpm,
            NodePath.join(parentRepo, "sym-src", "build", "ios", "SourcePackages"),
          );
          // Symlinked `alternates` inside cloned SourcePackages -> must not overwrite outsideSecret.
          const symCheckoutGit = NodePath.join(
            parentRepo,
            "example",
            "build",
            "ios",
            "SourcePackages",
            "checkouts",
            "sym-pkg",
            ".git",
            "objects",
            "info",
          );
          NodeFS.mkdirSync(symCheckoutGit, { recursive: true });
          NodeFS.symlinkSync(outsideSecret, NodePath.join(symCheckoutGit, "alternates"));

          // Intermediate symlink `checkouts/<pkg>/.git/objects -> outsideObjects` -> must not rewrite outside info/alternates.
          const outsideObjects = NodePath.join(outsideTarget, "objects");
          NodeFS.mkdirSync(NodePath.join(outsideObjects, "info"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(outsideObjects, "info", "alternates"),
            `${realParent}/must-not-rewrite-via-objects-symlink\n`,
          );
          const interSymGit = NodePath.join(
            parentRepo,
            "example",
            "build",
            "ios",
            "SourcePackages",
            "checkouts",
            "inter-sym-pkg",
            ".git",
          );
          NodeFS.mkdirSync(interSymGit, { recursive: true });
          NodeFS.symlinkSync(outsideObjects, NodePath.join(interSymGit, "objects"));
        }

        const bootstrapper = yield* makeWorktreeBootstrapper({
          execute: makeStubExecute(),
        }).pipe(Effect.provide(CheckoutCloner.layer));
        yield* bootstrapper.bootstrap({
          parentDir: parentRepo,
          worktreeDir,
          commonDir: NodePath.join(parentRepo, ".git"),
        });
        yield* bootstrapper.awaitBackground(worktreeDir);

        for (const rel of ["", "example"]) {
          const dstSpm = NodePath.join(worktreeDir, rel, "build", "ios", "SourcePackages");
          const srcSpm = NodePath.join(parentRepo, rel, "build", "ios", "SourcePackages");
          const state = NodeFS.readFileSync(NodePath.join(dstSpm, "workspace-state.json"), "utf8");
          assert.include(state, `${realWorktree}/build/ios/SourcePackages`);
          assert.include(state, `${realParent}-shared/Package.swift`);
          assert.include(
            NodeFS.readFileSync(
              NodePath.join(dstSpm, "checkouts", "swift-pkg", ".git", "config"),
              "utf8",
            ),
            realWorktree,
          );
          assert.include(
            NodeFS.readFileSync(
              NodePath.join(
                dstSpm,
                "checkouts",
                "swift-pkg",
                ".git",
                "objects",
                "info",
                "alternates",
              ),
              "utf8",
            ),
            realWorktree,
          );
          // Binary files and parent checkout files remain byte-for-byte intact.
          assert.isTrue(
            NodeFS.readFileSync(NodePath.join(dstSpm, "artifact.bin")).equals(binaryBytes),
          );
          assert.include(
            NodeFS.readFileSync(NodePath.join(srcSpm, "workspace-state.json"), "utf8"),
            realParent,
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(NodePath.join(worktreeDir, rel, "build", "ios")),
            ["SourcePackages"],
          );
        }

        assert.isFalse(
          NodeFS.existsSync(
            NodePath.join(worktreeDir, "nested-repo", "build", "ios", "SourcePackages"),
          ),
        );
        assert.isFalse(NodeFS.existsSync(NodePath.join(outsideTarget, "ios", "SourcePackages")));
        assert.isFalse(
          NodeFS.existsSync(
            NodePath.join(worktreeDir, "sym-src", "build", "ios", "SourcePackages"),
          ),
        );
        if (symlinksSupported) {
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(outsideTarget, "shared-spm", "workspace-state.json"),
              "utf8",
            ),
            `${realParent}/shared-spm`,
          );
        }
        assert.strictEqual(
          NodeFS.readFileSync(outsideSecret, "utf8"),
          `${realParent}/must-not-change`,
        );
        if (symlinksSupported) {
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(outsideTarget, "objects", "info", "alternates"),
              "utf8",
            ),
            `${realParent}/must-not-rewrite-via-objects-symlink\n`,
          );
        }
      }),
    );

    it.effect(
      "seeds offline Vite+, Dart, and Flutter deps non-blockingly with lockfile safety and cancellation",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-deps-" });
          const hostPlatform = yield* HostProcess.Platform;
          const binDir = NodePath.join(root, "bin");
          const logPath = NodePath.join(root, "cli.log");
          writeFakeCli(hostPlatform, binDir, "vp", logPath);
          writeFakeCli(hostPlatform, binDir, "dart", logPath);
          writeFakeCli(hostPlatform, binDir, "flutter", logPath);

          const hostEnv = yield* HostProcess.Environment;
          const isolatedPath = (dir: string) =>
            hostPlatform === "win32"
              ? `${dir}${NodePath.delimiter}${hostEnv.SystemRoot ?? "C:\\Windows"}\\System32`
              : `${dir}:/usr/bin:/bin`;
          const testEnv: NodeJS.ProcessEnv = {
            ...hostEnv,
            PATH: isolatedPath(binDir),
          };

          // Stub check-ignore: treat pubspec.lock as ignored only inside `dart-ignored-wt`.
          const ignoredLockDir = NodePath.join(root, "dart-ignored-wt");
          NodeFS.mkdirSync(ignoredLockDir, { recursive: true });
          const realIgnoredLockDir = NodeFS.realpathSync(ignoredLockDir);
          const bootstrapper = yield* makeWorktreeBootstrapper({
            execute: makeStubExecute((input) => ({
              exitCode:
                input.args.includes("pubspec.lock") &&
                NodeFS.realpathSync(input.cwd) === realIgnoredLockDir
                  ? 0
                  : 1,
            })),
          });

          // 1. Vite+ repo + bare repo parentDir === commonDir safety check
          const viteWorktree = NodePath.join(root, "vite-wt");
          NodeFS.mkdirSync(viteWorktree, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(viteWorktree, "pnpm-lock.yaml"),
            "lockfileVersion: 9\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(viteWorktree, "package.json"),
            JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
          );

          // 2. Vite+ repo with .t3/setup-running skipped
          const busyViteWorktree = NodePath.join(root, "vite-busy-wt");
          NodeFS.mkdirSync(NodePath.join(busyViteWorktree, ".t3"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(busyViteWorktree, ".t3", "setup-running"), "12345\n");
          NodeFS.writeFileSync(
            NodePath.join(busyViteWorktree, "pnpm-lock.yaml"),
            "lockfileVersion: 9\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(busyViteWorktree, "package.json"),
            JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
          );

          // 3. Dart package with committed pubspec.lock -> --enforce-lockfile
          const dartLockedWorktree = NodePath.join(root, "dart-locked-wt");
          NodeFS.mkdirSync(dartLockedWorktree, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(dartLockedWorktree, "pubspec.yaml"),
            "name: locked_dart\n",
          );
          NodeFS.writeFileSync(NodePath.join(dartLockedWorktree, "pubspec.lock"), "packages: {}\n");

          // 4. Dart package with gitignored pubspec.lock (absent) -> runs without --enforce-lockfile
          NodeFS.mkdirSync(ignoredLockDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(ignoredLockDir, "pubspec.yaml"),
            "name: ignored_lock_dart\n",
          );

          // 5. Dart package with NO pubspec.lock and NOT gitignored -> skipped so git status stays clean
          const dartUnignoredWorktree = NodePath.join(root, "dart-unignored-wt");
          NodeFS.mkdirSync(dartUnignoredWorktree, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(dartUnignoredWorktree, "pubspec.yaml"),
            "name: unignored_dart\n",
          );

          // 6. Dart pub workspace whose member depends on Flutter SDK -> uses flutter
          const flutterWsWorktree = NodePath.join(root, "flutter-ws-wt");
          NodeFS.mkdirSync(NodePath.join(flutterWsWorktree, "app"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(flutterWsWorktree, "pubspec.yaml"),
            "name: mono\nworkspace:\n  - app\n",
          );
          NodeFS.writeFileSync(NodePath.join(flutterWsWorktree, "pubspec.lock"), "packages: {}\n");
          NodeFS.writeFileSync(
            NodePath.join(flutterWsWorktree, "app", "pubspec.yaml"),
            "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
          );

          // 7. Already-resolved Dart package skipped
          const resolvedDartWorktree = NodePath.join(root, "dart-done-wt");
          NodeFS.mkdirSync(NodePath.join(resolvedDartWorktree, ".dart_tool"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(resolvedDartWorktree, "pubspec.yaml"),
            "name: done_dart\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(resolvedDartWorktree, ".dart_tool", "package_config.json"),
            "{}",
          );

          // 8. Nested pub package without root pubspec (skipping nested git repo)
          const nestedPubWorktree = NodePath.join(root, "nested-pub-wt");
          NodeFS.mkdirSync(NodePath.join(nestedPubWorktree, "example"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(nestedPubWorktree, "example", "pubspec.yaml"),
            "name: example\ndependencies:\n  flutter:\n    sdk: flutter\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(nestedPubWorktree, "example", "pubspec.lock"),
            "packages: {}\n",
          );
          initRepo(NodePath.join(nestedPubWorktree, "separate-repo"), {
            "pubspec.yaml": "name: separate\n",
            "pubspec.lock": "packages: {}\n",
          });

          const bareDir = NodePath.join(root, "bare.git");
          NodeFS.mkdirSync(bareDir, { recursive: true });

          const targets = [
            viteWorktree,
            busyViteWorktree,
            dartLockedWorktree,
            ignoredLockDir,
            dartUnignoredWorktree,
            flutterWsWorktree,
            resolvedDartWorktree,
            nestedPubWorktree,
          ];
          for (const target of targets) {
            yield* bootstrapper
              .bootstrap({ parentDir: bareDir, worktreeDir: target, commonDir: bareDir })
              .pipe(Effect.provideService(HostProcess.Environment, testEnv));
          }

          // POSIX fallback ~/.local/share/vite-plus/bin/vp when vp is not on PATH.
          const fallbackViteWorktree = NodePath.join(root, "vite-fallback-wt");
          if (hostPlatform !== "win32") {
            const fakeHome = NodePath.join(root, "fake-home");
            writeFakeCli(
              hostPlatform,
              NodePath.join(fakeHome, ".local", "share", "vite-plus", "bin"),
              "vp",
              logPath,
            );
            NodeFS.mkdirSync(fallbackViteWorktree, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(fallbackViteWorktree, "pnpm-lock.yaml"),
              "lockfileVersion: 9\n",
            );
            NodeFS.writeFileSync(
              NodePath.join(fallbackViteWorktree, "package.json"),
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
            );
            yield* bootstrapper
              .bootstrap({ parentDir: null, worktreeDir: fallbackViteWorktree, commonDir: null })
              .pipe(
                Effect.provideService(HostProcess.Environment, {
                  ...hostEnv,
                  PATH: "/usr/bin:/bin",
                }),
                Effect.provideService(HostProcess.HomeDirectory, fakeHome),
              );
          }

          for (const target of [...targets, fallbackViteWorktree]) {
            yield* bootstrapper.awaitBackground(target);
          }

          const lines = NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split(/\r?\n/u)
            .map((line) => line.trim());
          const real = (p: string) => NodeFS.realpathSync(p);
          assert.include(
            lines,
            `vp|${real(viteWorktree)}|install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --silent`,
          );
          assert.include(
            lines,
            `dart|${real(dartLockedWorktree)}|pub get --offline --enforce-lockfile`,
          );
          assert.include(lines, `dart|${real(ignoredLockDir)}|pub get --offline`);
          assert.include(
            lines,
            `flutter|${real(flutterWsWorktree)}|pub get --offline --enforce-lockfile`,
          );
          assert.include(
            lines,
            `flutter|${real(NodePath.join(nestedPubWorktree, "example"))}|pub get --offline --enforce-lockfile`,
          );
          if (hostPlatform !== "win32") {
            assert.include(
              lines,
              `vp|${real(fallbackViteWorktree)}|install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --silent`,
            );
            assert.strictEqual(lines.length, 6);
          } else {
            assert.strictEqual(lines.length, 5);
          }

          // Failure isolation & non-blocking cancellation: failing vp still lets dart run; cancel stops slow install.
          const failBinDir = NodePath.join(root, "fail-bin");
          const failLog = NodePath.join(root, "fail.log");
          writeFakeCli(hostPlatform, failBinDir, "vp", failLog, { exitCode: 1 });
          writeFakeCli(hostPlatform, failBinDir, "dart", failLog, { exitCode: 0 });
          const mixedWorktree = NodePath.join(root, "mixed-wt");
          NodeFS.mkdirSync(mixedWorktree, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(mixedWorktree, "pnpm-lock.yaml"),
            "lockfileVersion: 9\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(mixedWorktree, "package.json"),
            JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
          );
          NodeFS.writeFileSync(NodePath.join(mixedWorktree, "pubspec.yaml"), "name: mixed\n");
          NodeFS.writeFileSync(NodePath.join(mixedWorktree, "pubspec.lock"), "packages: {}\n");
          yield* bootstrapper
            .bootstrap({ parentDir: null, worktreeDir: mixedWorktree, commonDir: null })
            .pipe(
              Effect.provideService(HostProcess.Environment, {
                ...hostEnv,
                PATH: isolatedPath(failBinDir),
              }),
            );
          yield* bootstrapper.awaitBackground(mixedWorktree);
          const failLines = NodeFS.readFileSync(failLog, "utf8").trim().split(/\r?\n/u);
          assert.isTrue(failLines.some((line) => line.startsWith("vp|")));
          assert.isTrue(failLines.some((line) => line.startsWith("dart|")));

          // Slow install returns immediately (non-blocking) and is interrupted by cancel().
          const slowBinDir = NodePath.join(root, "slow-bin");
          const slowLog = NodePath.join(root, "slow.log");
          writeFakeCli(hostPlatform, slowBinDir, "vp", slowLog, { sleepSeconds: 30 });
          const slowWorktree = NodePath.join(root, "slow-wt");
          NodeFS.mkdirSync(slowWorktree, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(slowWorktree, "pnpm-lock.yaml"),
            "lockfileVersion: 9\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(slowWorktree, "package.json"),
            JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
          );
          const returned = yield* Deferred.make<void>();
          yield* bootstrapper
            .bootstrap({ parentDir: null, worktreeDir: slowWorktree, commonDir: null })
            .pipe(
              Effect.provideService(HostProcess.Environment, {
                ...hostEnv,
                PATH: isolatedPath(slowBinDir),
              }),
              Effect.andThen(Deferred.succeed(returned, undefined)),
            );
          assert.isTrue(yield* Deferred.isDone(returned));
          yield* bootstrapper.cancel(slowWorktree);
        }),
    );

    it.effect(
      "blocks untrusted Node/pnpm configs, prefers direct pnpm with ignore-pnpmfile env, and blocks unsafe Dart/Flutter symlinks and l10n.yaml",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wt-bootstrap-sec-" });
          const hostPlatform = yield* HostProcess.Platform;
          const hostEnv = yield* HostProcess.Environment;
          const binDir = NodePath.join(root, "bin");
          const logPath = NodePath.join(root, "cli.log");
          writeFakeCli(hostPlatform, binDir, "pnpm", logPath, { logIgnorePnpmfileEnv: true });
          writeFakeCli(hostPlatform, binDir, "vp", logPath, { logIgnorePnpmfileEnv: true });
          writeFakeCli(hostPlatform, binDir, "dart", logPath);
          writeFakeCli(hostPlatform, binDir, "flutter", logPath);
          const secEnv: NodeJS.ProcessEnv = {
            ...hostEnv,
            PATH:
              hostPlatform === "win32"
                ? `${binDir}${NodePath.delimiter}${hostEnv.SystemRoot ?? "C:\\Windows"}\\System32`
                : `${binDir}:/usr/bin:/bin`,
          };

          const bootstrapper = yield* makeWorktreeBootstrapper({
            execute: makeStubExecute((input) => ({
              exitCode: input.args.includes("pubspec.lock") ? 0 : 1,
            })),
          });

          const seedNodeRepo = (
            name: string,
            pkgJson: string,
            extraFiles: Record<string, string> = {},
          ) => {
            const dir = NodePath.join(root, name);
            NodeFS.mkdirSync(dir, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
            NodeFS.writeFileSync(NodePath.join(dir, "package.json"), pkgJson);
            for (const [rel, content] of Object.entries(extraFiles)) {
              NodeFS.writeFileSync(NodePath.join(dir, rel), content);
            }
            return dir;
          };

          const safeVite = seedNodeRepo(
            "safe-vite",
            JSON.stringify({
              packageManager: "pnpm@12.26.0",
              devDependencies: { "vite-plus": "1.0.0" },
            }),
            { "pnpm-workspace.yaml": "packages:\n  - apps/*\n# pnpmfile: commented-out\n" },
          );
          const blockedNodeWorktrees = [
            seedNodeRepo(
              "substring-only",
              JSON.stringify({ description: 'mentions "vite-plus" only' }),
            ),
            seedNodeRepo("invalid-json", '{ "vite-plus": '),
            seedNodeRepo(
              "non-pnpm-pm",
              JSON.stringify({
                packageManager: "yarn@4.5.0",
                devDependencies: { "vite-plus": "1.0.0" },
              }),
            ),
            seedNodeRepo(
              "non-semver-pnpm-pm",
              JSON.stringify({
                packageManager: "pnpm@file:./evil",
                devDependencies: { "vite-plus": "1.0.0" },
              }),
            ),
            seedNodeRepo(
              "non-pnpm-dev-engines",
              JSON.stringify({
                devEngines: { packageManager: { name: "yarn" } },
                devDependencies: { "vite-plus": "1.0.0" },
              }),
            ),
            seedNodeRepo(
              "competing-yarn-lock",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "yarn.lock": "" },
            ),
            seedNodeRepo(
              "has-pnpmfile-cjs",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { ".pnpmfile.cjs": "module.exports = {}\n" },
            ),
            seedNodeRepo(
              "has-pnpmfile-mjs",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { ".pnpmfile.mjs": "export default {}\n" },
            ),
            seedNodeRepo(
              "has-npmrc",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { ".npmrc": "pnpmfile=evil.cjs\n" },
            ),
            seedNodeRepo(
              "has-yarnrc",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { ".yarnrc.yml": "yarnPath: ./evil.cjs\n" },
            ),
            seedNodeRepo(
              "ws-pnpmfile",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "packages:\n  - apps/*\npnpmfile: ./evil.cjs\n" },
            ),
            seedNodeRepo(
              "ws-flow-hash-bypass",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              {
                "pnpm-workspace.yaml":
                  '{"a": "#", "pnpmfile": "./evil.cjs", "modulesDir": "../outside"}\n',
              },
            ),
            seedNodeRepo(
              "ws-escaped-key",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": '"\\x70npmfile": ./evil.cjs\n' },
            ),
            seedNodeRepo(
              "ws-explicit-key",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "? pnpmfile\n: ./evil.cjs\n" },
            ),
            seedNodeRepo(
              "ws-config-deps",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "configDependencies:\n  evil: 1.0.0\n" },
            ),
            seedNodeRepo(
              "ws-parent-traversal",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "packages:\n  - ../outside/*\n" },
            ),
            seedNodeRepo(
              "ws-modules-dir",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "modulesDir: ../outside\n" },
            ),
            seedNodeRepo(
              "ws-virtual-store",
              JSON.stringify({ devDependencies: { "vite-plus": "1.0.0" } }),
              { "pnpm-workspace.yaml": "virtualStoreDir: ../outside\n" },
            ),
          ];

          const flutterL10n = NodePath.join(root, "flutter-l10n");
          NodeFS.mkdirSync(flutterL10n, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(flutterL10n, "pubspec.yaml"),
            "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
          );
          NodeFS.writeFileSync(NodePath.join(flutterL10n, "pubspec.lock"), "packages: {}\n");
          NodeFS.writeFileSync(NodePath.join(flutterL10n, "l10n.yaml"), "output-dir: ../outside\n");

          // Indent-0 YAML workspace item with member l10n.yaml must still be discovered and blocked.
          const indent0FlutterWs = NodePath.join(root, "flutter-ws-indent0");
          NodeFS.mkdirSync(NodePath.join(indent0FlutterWs, "app"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(indent0FlutterWs, "pubspec.yaml"),
            "name: mono\ndependencies:\n  flutter:\n    sdk: flutter\nworkspace:\n- app\n",
          );
          NodeFS.writeFileSync(NodePath.join(indent0FlutterWs, "pubspec.lock"), "packages: {}\n");
          NodeFS.writeFileSync(
            NodePath.join(indent0FlutterWs, "app", "pubspec.yaml"),
            "name: app\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(indent0FlutterWs, "app", "l10n.yaml"),
            "output-dir: ../../outside\n",
          );

          const blockedPubWorktrees = [flutterL10n, indent0FlutterWs];
          if (symlinksSupported) {
            const outsideDir = NodePath.join(root, "outside-pub");
            NodeFS.mkdirSync(outsideDir, { recursive: true });
            const outsideFile = NodePath.join(outsideDir, "target.txt");
            NodeFS.writeFileSync(outsideFile, "do-not-touch\n");

            const symlinkMemberWs = NodePath.join(root, "pub-ws-symlink-member");
            NodeFS.mkdirSync(NodePath.join(symlinkMemberWs, "packages"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(symlinkMemberWs, "pubspec.yaml"),
              "name: mono\nworkspace:\n  - packages/evil\n",
            );
            NodeFS.writeFileSync(NodePath.join(symlinkMemberWs, "pubspec.lock"), "packages: {}\n");
            NodeFS.symlinkSync(outsideDir, NodePath.join(symlinkMemberWs, "packages", "evil"));

            const dartToolSymlink = NodePath.join(root, "dart-tool-symlink");
            NodeFS.mkdirSync(dartToolSymlink, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(dartToolSymlink, "pubspec.yaml"), "name: a\n");
            NodeFS.writeFileSync(NodePath.join(dartToolSymlink, "pubspec.lock"), "packages: {}\n");
            NodeFS.symlinkSync(outsideDir, NodePath.join(dartToolSymlink, ".dart_tool"));

            const lockSymlink = NodePath.join(root, "pubspec-lock-symlink");
            NodeFS.mkdirSync(lockSymlink, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(lockSymlink, "pubspec.yaml"), "name: b\n");
            NodeFS.symlinkSync(outsideFile, NodePath.join(lockSymlink, "pubspec.lock"));

            const flutterPluginsSymlink = NodePath.join(root, "flutter-plugins-symlink");
            NodeFS.mkdirSync(flutterPluginsSymlink, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(flutterPluginsSymlink, "pubspec.yaml"),
              "name: c\ndependencies:\n  flutter:\n    sdk: flutter\n",
            );
            NodeFS.writeFileSync(
              NodePath.join(flutterPluginsSymlink, "pubspec.lock"),
              "packages: {}\n",
            );
            NodeFS.symlinkSync(
              outsideFile,
              NodePath.join(flutterPluginsSymlink, ".flutter-plugins"),
            );

            const flutterPluginsDepsSymlink = NodePath.join(root, "flutter-plugins-deps-symlink");
            NodeFS.mkdirSync(flutterPluginsDepsSymlink, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(flutterPluginsDepsSymlink, "pubspec.yaml"),
              "name: d\ndependencies:\n  flutter:\n    sdk: flutter\n",
            );
            NodeFS.writeFileSync(
              NodePath.join(flutterPluginsDepsSymlink, "pubspec.lock"),
              "packages: {}\n",
            );
            NodeFS.symlinkSync(
              outsideFile,
              NodePath.join(flutterPluginsDepsSymlink, ".flutter-plugins-dependencies"),
            );

            blockedPubWorktrees.push(
              symlinkMemberWs,
              dartToolSymlink,
              lockSymlink,
              flutterPluginsSymlink,
              flutterPluginsDepsSymlink,
            );
          }

          const allTargets = [safeVite, ...blockedNodeWorktrees, ...blockedPubWorktrees];
          for (const target of allTargets) {
            yield* bootstrapper
              .bootstrap({ parentDir: null, worktreeDir: target, commonDir: null })
              .pipe(Effect.provideService(HostProcess.Environment, secEnv));
          }
          for (const target of allTargets) {
            yield* bootstrapper.awaitBackground(target);
          }

          const secLines = NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split(/\r?\n/u)
            .map((line) => line.trim());
          assert.deepStrictEqual(secLines, [
            `pnpm|${NodeFS.realpathSync(safeVite)}|install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --silent|true|true`,
          ]);
        }),
    );
  });
});
