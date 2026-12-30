# Contributing to R5 Code

R5 Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) maintained by [@Rexios80](https://github.com/Rexios80).

## Where to file issues and PRs

- **Bug in upstream T3 Code:** Please open the issue or PR against [pingdotgg/t3code](https://github.com/pingdotgg/t3code) so everyone benefits.
- **Bug in an R5 Code feature, branding, or release build:** Open an issue or PR in this repository against the `fork` branch.

## How fork changes are structured

All R5 Code changes live directly on the `fork` branch, which merges upstream `pingdotgg/t3code` nightlies incrementally (tracked in [`fork/upstream-state.json`](./fork/upstream-state.json)) while keeping `.github/workflows/` pinned to `fork`. Build-time copy/config branding is applied by [`fork/scripts/apply-branding.mjs`](./fork/scripts/apply-branding.mjs) so user-facing string swaps do not create merge conflicts against upstream.

When proposing a change:

- Branch from `fork` and open a PR targeting `fork`.
- If a fix belongs upstream, prefer opening a PR on `pingdotgg/t3code` as well.
- Keep R5 Code branding clearly distinct from T3 Code (see [TRADEMARK.md](./TRADEMARK.md)).

## Local development

See [docs/operations/00_development.md](./docs/operations/00_development.md#first-checkout) for local build and dev server setup.
