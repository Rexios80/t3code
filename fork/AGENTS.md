# R5 Code Fork Guide (`Rexios80/t3code`)

This repository is the **R5 Code** fork of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code). Read this before making changes, opening PRs, or resolving upstream sync conflicts.

## Architecture

- **Single long-lived branch: `fork` (`origin/HEAD`).** All R5 Code features, structural/visual branding, `scripts/build-desktop-artifact.ts` overrides, `fork/*` assets/scripts/push-broker, and `.github/workflows/fork-*.yml` live directly on `fork`.
- **Incremental upstream merges.** `fork` merges upstream nightly tags from `pingdotgg/t3code` using real Git merge commits. The currently merged upstream tag and SHA are recorded in [`fork/upstream-state.json`](./upstream-state.json).
- **`.github/workflows/` is pinned to `fork`.** Upstream edits workflows several times a day and GitHub's `GITHUB_TOKEN` refuses pushes touching `.github/workflows/*`. Automated and manual upstream merges always keep `fork`'s `.github/workflows/` verbatim.
- **Build-time copy/config branding.** [`fork/scripts/apply-branding.mjs`](./scripts/apply-branding.mjs) rewrites user-facing `"T3 Code"` copy, release/issue URLs, and `apps/mobile/app.config.ts` icon colors/permissions at build time. **Do not commit the output of `apply-branding.mjs` to `fork`** — leaving those files untouched prevents merge conflicts with upstream.
- **Binary brand assets** (`fork/app-icon.icon/`, `fork/r5-macos-1024.png`, `fork/dmg-background-nightly.svg`, `fork/mobile-assets/*`) live under `fork/` and are copied (and compiled to `Assets.car` on macOS) into place during CI builds by [`fork/scripts/ci-helpers.sh`](./scripts/ci-helpers.sh) and `.github/workflows/fork-mobile-release.yml` so upstream image updates never cause binary conflicts.
- **Fork-owned docs & i18n merge drivers.** [`.gitattributes`](../.gitattributes) sets `merge=ours` for fork-owned repo docs/templates (`README.md`, `CONTRIBUTING.md`, `.github/SECURITY.md`, `.github/pull_request_template.md`, `.github/ISSUE_TEMPLATE/**`) and `merge=json-i18n` for `apps/*/src/i18n/translations/*.json`.

## Developing features & fixes

1. **Branch from `origin/fork`** (`origin/HEAD` — default worktrees work out of the box) and open PRs targeting `Rexios80/t3code` base `fork`.
2. **Keep SQLite schema additions idempotent** (`CREATE TABLE IF NOT EXISTS ...`) instead of adding numbered migrations that collide with upstream.
3. **Verify before shipping:**
   - Run `vp run check:changed` and relevant targeted tests.
   - If you modified any branding-anchor file (`apps/mobile/app.config.ts`, `apps/web/src/branding.ts`, `apps/web/src/lib/bootError.ts`, `apps/desktop/src/app/DesktopStartupRecovery.ts`), dry-run `node fork/scripts/apply-branding.mjs` to verify all required anchors still match, then revert its working-tree edits (`git checkout -- .`) before committing.
4. **Merge method for normal feature/fix PRs:** squash-merge into `fork`.
5. **Upstreaming a change to `pingdotgg/t3code`:** cherry-pick or branch the clean commit onto `upstream/main` and open a PR against `pingdotgg/t3code`.

## Resolving an upstream sync conflict (`fork-sync` issue)

When `.github/workflows/fork-release.yml` cannot auto-merge a new upstream nightly `<upstream_tag>` (`<upstream_sha>`):

1. Fetch `origin` and `upstream`, and create a branch off `origin/fork`.
2. Configure the fork merge drivers in the worktree:
   ```bash
   git config merge.ours.driver true
   git config merge.json-i18n.driver "node \"$PWD/fork/scripts/merge-json-i18n.cjs\" %O %A %B"
   ```
3. Start the merge without committing:
   ```bash
   git merge --no-commit --no-ff <upstream_sha>
   ```
4. Pin `.github/workflows/` back to `HEAD`:
   ```bash
   git rm -rf --quiet --ignore-unmatch .github/workflows
   git checkout HEAD -- .github/workflows
   ```
5. Resolve the remaining conflicted files. (If `apps/server/src/provider/agentContextBudget.json` conflicts, regenerate or keep `HEAD`.)
6. Update [`fork/upstream-state.json`](./upstream-state.json) with the new `upstreamTag` and `upstreamSha`.
7. Verify `git diff --name-only HEAD -- .github/workflows` is empty, dry-run `node fork/scripts/apply-branding.mjs` (then revert only the branding edits), and run `vp run check:changed` on resolved files.
8. Commit the merge (`chore(fork): merge upstream <upstream_tag> (<short_sha>)`), open a PR targeting `fork`, and **merge with a regular merge commit — NEVER squash-merge**. Squash-merging drops `<upstream_sha>` from `fork`'s ancestry and breaks incremental merging on the next sync.

## Releases & deployment

- **Desktop/server release (`.github/workflows/fork-release.yml`):**
  - Pushes to `fork` build and publish immediately without chasing upstream (docs/push-broker-only paths are ignored).
  - Daily schedule (`23 8 * * *`) merges the latest upstream nightly into `fork` and builds.
  - Manual dispatch: `gh workflow run fork-release.yml --repo Rexios80/t3code --ref fork` (`-f sync_upstream=false` skips upstream sync; `-f force=true` rebuilds the same `fork` commit).
- **Mobile release (`.github/workflows/fork-mobile-release.yml`):** triggers automatically when `Fork Nightly Release` publishes a new release tag, building from the already-branded release tag plus `fork/mobile-assets/`.
- **Push broker (`fork/push-broker/`):** confirm before live deploys; deploy from `fork/push-broker` using `npx --yes wrangler deploy`.
