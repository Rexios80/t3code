<p align="center">
  <a href="https://github.com/Rexios80/t3code/releases">
    <img src="./fork/r5-macos-1024.png" width="88" height="88" alt="R5 Code logo" />
  </a>
</p>

<h1 align="center">R5 Code</h1>

<p align="center">An unofficial fork of T3 Code with extra quality-of-life patches and automated nightly builds for desktop and mobile.</p>

<p align="center">
  <a href="https://github.com/Rexios80/t3code/releases"><strong>Download</strong></a> ·
  <a href="https://testflight.apple.com/join/gKedTh5g"><strong>iOS TestFlight</strong></a> ·
  <a href="https://github.com/Rexios80/t3code/issues">Issues</a> ·
  <a href="https://github.com/pingdotgg/t3code">Upstream T3 Code</a>
</p>

<p align="center">
  <img src="https://github.com/user-attachments/assets/64c9640b-7b39-4450-a754-04db23fbd51b" alt="R5 Code with the Obsidian Aurora theme" />
</p>

> [!IMPORTANT]
> **Unofficial Fork:** R5 Code is an unofficial fork built from the open-source [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. For the official app and support, visit [t3.codes](https://t3.codes) or [pingdotgg/t3code](https://github.com/pingdotgg/t3code).

## What's added on top of upstream

R5 Code tracks upstream T3 Code nightly releases on the `fork` branch. Many of the changes smooth out workflows with Antigravity and agentic PR review, alongside desktop and mobile quality-of-life improvements:

### Review & PRs

- **Rendered Markdown preview:** Toggle rendered Markdown preview directly inside the Diff panel and PR Code tab.
- **PR stack navigation:** Header stepper, intent prefetching, and keyboard shortcuts for navigating stacked PRs.
- **Local PR self-approval:** Head-SHA-pinned local sign-off for self-authored agent PRs across web, mobile, and MCP tools.
- **Extra git and GitHub MCP tools:** Built-in MCP tools for worktree git/stack/tag operations, PR assignees, admin merge, and issue updates.

### Approvals & Agents

- **LLM approval summaries:** Generates plain-language summaries for tool and command permission requests so approvals are faster to review.
- **ACP push-hook approvals in the UI:** Surfaces push-hook approval prompts directly in the UI for ACP providers and remembers approved push-hook digests across PRs, threads, worktrees, and restarts.
- **Global `AGENTS.md` for Cursor:** Injects `~/.agents/AGENTS.md` as a fallback for the Cursor provider.
- **Cleaner repo auto-discovery:** Ignores scratch directory repositories in "No project" `trackedFolders` auto-discovery.

### Desktop, Mobile & Environments

- **Mobile split diff viewer:** Side-by-side split diff layout option on iOS and Android.
- **R5 mobile push notifications & Live Activities:** Dedicated Cloudflare Workers push broker (`fork/push-broker`) powering notifications and Live Activities for the R5 mobile apps.
- **Host battery monitoring and sleep control:** Shows host battery status with low-battery warnings and adds a button to put a remote environment to sleep.
- **Sync settings between environments:** Copy portable settings and provider configurations across connected environments.
- **Auto-install updates when idle:** Automatically installs downloaded desktop updates after all threads have been idle for a configured duration.
- **Improved simulator and device tools:** Prefers already-booted simulators in `device_open`, shuts down idle auto-booted virtual devices, includes never-booted iPad simulators in `device_list`, and adds `device_exec`, `device_detail`, and `device_action` MCP tools.
- **R5 Code branding:** Separate app name, bundle IDs (`dev.rexios.r5code` / `dev.rexios.r5code.mobile`), Aurora Twilight theme art, splash screens, and app icons.

## Download

Grab the latest build from [GitHub Releases](https://github.com/Rexios80/t3code/releases) or join the [iOS TestFlight](https://testflight.apple.com/join/gKedTh5g). Releases are published as pre-releases and support in-app auto-updates on desktop.

| Platform | File / Link | Notes |
| --- | --- | --- |
| macOS (Apple Silicon) | `R5-Code-*-arm64.dmg` | Signed and notarized, auto-updates |
| Windows (x64) | `R5-Code-*-x64.exe` | NSIS installer, auto-updates (unsigned, so SmartScreen may prompt on first run) |
| Linux (x64) | `R5-Code-Nightly-x86_64.AppImage` or `R5-Code-*-amd64.deb` | AppImage auto-updates when run directly |
| Linux (arm64) | `R5-Code-Nightly-arm64.AppImage` or `R5-Code-*-arm64.deb` | AppImage auto-updates when run directly |
| iOS | [TestFlight Public Beta](https://testflight.apple.com/join/gKedTh5g) | Supports T3 Connect, push notifications, and Live Activities |
| Android | `R5-Code-*-android.apk` | Signed APK attached to each GitHub Release |

### Agents and local data

- **Agents:** R5 Code drives the same locally installed and signed-in agent CLIs as upstream (Claude Code, Codex, Cursor, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, and ACP agents).
- **Existing data:** By default, R5 Code uses the same `~/.t3/userdata` directory as T3 Code, so existing threads, projects, and settings carry over. Quit official T3 Code before launching R5 Code, or set `T3CODE_HOME` to keep separate state.

## How nightly builds work

The [`Fork Nightly Release`](./.github/workflows/fork-release.yml) workflow runs on pushes to `fork`, on a daily schedule (to merge upstream nightlies), and on manual dispatch, followed automatically by [`Fork Mobile Release`](./.github/workflows/fork-mobile-release.yml):

1. On scheduled/manual syncs, merges the latest upstream nightly tag from `pingdotgg/t3code` into `fork` (keeping `.github/workflows/` pinned to `fork`) and updates [`fork/upstream-state.json`](./fork/upstream-state.json).
2. Skips building if the current `fork` commit already has a published release (unless forced).
3. Applies build-time copy/config branding via [`fork/scripts/apply-branding.mjs`](./fork/scripts/apply-branding.mjs) and installs R5 icons/assets.
4. Builds desktop installers for macOS arm64, Windows x64, Linux x64, and Linux arm64, then publishes the release and updates the `update-feed` release for the desktop auto-updater.
5. Builds the iOS app (uploaded and distributed to TestFlight) and signed Android APK (attached to the GitHub Release).

## Reporting issues

- **R5 Code / fork-patch bugs:** Open an issue in [this repository](https://github.com/Rexios80/t3code/issues).
- **Upstream T3 Code bugs:** Please report issues that also happen in official T3 Code at [pingdotgg/t3code](https://github.com/pingdotgg/t3code/issues).

See [CONTRIBUTING.md](./CONTRIBUTING.md) if you want to help out, and [.github/SECURITY.md](./.github/SECURITY.md) for security reports.

## License and trademarks

The source code in this repository is licensed under the [MIT License](./LICENSE).

R5 Code is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code by T3 Tools, Inc. The MIT License applies only to the source code and does not grant rights to T3 Tools, Inc.'s trademarks or branding. See [TRADEMARK.md](./TRADEMARK.md) for upstream's trademark policy.
