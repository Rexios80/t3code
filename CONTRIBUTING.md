# Contributing to R5 Code

R5 Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) maintained by [@Rexios80](https://github.com/Rexios80).

## Where to file issues and PRs

- **Bug in upstream T3 Code:** Please open the issue or PR against [pingdotgg/t3code](https://github.com/pingdotgg/t3code) so everyone benefits.
- **Bug in an R5 Code patch, branding, or release build:** Open an issue or PR in this repository against the `fork` branch (or the relevant patch branch listed in [`fork/patches.json`](./fork/patches.json)).

## How fork changes are structured

This repository's `fork` branch holds only the fork control files (`.github/workflows/fork-release.yml`, `.github/workflows/fork-mobile-release.yml`, `fork/*`, and fork docs). Feature and fix patches live on separate branches registered in [`fork/patches.json`](./fork/patches.json) and are replayed onto the latest upstream nightly during each release build.

When proposing a change:

- Keep each patch branch focused on one feature or fix so it stays easy to rebase onto upstream nightlies.
- If a fix belongs upstream, prefer opening a PR on `pingdotgg/t3code` and optionally referencing its PR number in `fork/patches.json` so the build pipeline drops it once merged.
- Keep R5 Code branding clearly distinct from T3 Code (see [TRADEMARK.md](./TRADEMARK.md)).

## Local development

See [docs/operations/00_development.md](./docs/operations/00_development.md#first-checkout) for local build and dev server setup.
