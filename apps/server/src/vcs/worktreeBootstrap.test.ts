// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git directly and inspect files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";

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
  });
});
