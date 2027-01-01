#!/usr/bin/env bash
set -euo pipefail

checkout_repo_mirror() {
  local repo="$1"
  local commit_sha="$2"
  local target_dir="${3:-$PWD}"
  local mirror="$HOME/.cache/r5-fork-git/repo.git"

  mkdir -p "$mirror"
  if ! git -C "$mirror" rev-parse --is-bare-repository >/dev/null 2>&1; then
    find "$mirror" -mindepth 1 -delete
    git init --bare "$mirror"
  fi
  rm -f "$mirror"/shallow.lock "$mirror"/FETCH_HEAD.lock "$mirror"/packed-refs.lock "$mirror"/gc.pid
  rm -rf "$mirror/worktrees"
  git -C "$mirror" worktree prune
  git -C "$mirror" config extensions.worktreeConfig true
  git -C "$mirror" remote set-url origin "https://github.com/${repo}.git" 2>/dev/null || \
    git -C "$mirror" remote add origin "https://github.com/${repo}.git"

  if ! git -C "$mirror" --no-lazy-fetch cat-file -e "${commit_sha}^{commit}" 2>/dev/null; then
    local auth_args=()
    if [[ -n "${GH_TOKEN:-}" ]]; then
      local auth_header
      auth_header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\r\n')"
      auth_args=(-c "http.https://github.com/.extraheader=${auth_header}")
    fi
    git -C "$mirror" "${auth_args[@]}" fetch --filter=blob:none --no-tags origin \
      "+${commit_sha}:refs/r5/latest-build"
  fi

  find "$target_dir" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  git -C "$mirror" worktree add --detach --no-checkout "$target_dir" "$commit_sha"
  git -C "$target_dir" config --worktree core.bare false
  git -C "$target_dir" sparse-checkout set --no-cone '/*' '!/.repos/'
  git -C "$target_dir" -c checkout.workers=0 checkout --detach "$commit_sha"
  test "$(git -C "$target_dir" rev-parse HEAD)" = "$commit_sha"
}

install_brand_assets() {
  local bundle_dir="$1"
  local platform="$2"
  local icons="$bundle_dir/icons"

  cp "$bundle_dir/r5-macos-1024.png" assets/nightly/nightly-macos-1024.png
  if [[ "$platform" != "mac" ]]; then
    cp "$bundle_dir/r5-macos-1024.png" assets/nightly/nightly-universal-1024.png
  fi
  cp "$icons/nightly-web-favicon-16x16.png" assets/nightly/nightly-web-favicon-16x16.png
  cp "$icons/nightly-web-favicon-32x32.png" assets/nightly/nightly-web-favicon-32x32.png
  cp "$icons/nightly-web-apple-touch-180.png" assets/nightly/nightly-web-apple-touch-180.png
  cp "$icons/nightly-web-icon-192x192.png" assets/nightly/nightly-web-icon-192x192.png
  cp "$icons/nightly-web-icon-512x512.png" assets/nightly/nightly-web-icon-512x512.png
  cp "$icons/nightly-web-favicon.ico" assets/nightly/nightly-web-favicon.ico
  if [[ "$platform" == "win" ]]; then
    cp "$icons/nightly-windows.ico" assets/nightly/nightly-windows.ico
  elif [[ "$platform" == "mac" ]]; then
    cp "$bundle_dir/dmg-background-nightly.svg" apps/desktop/resources/dmg/dmg-background-nightly.svg
    rm -rf assets/nightly/app-icon.icon assets/nightly/Assets.car assets/nightly/app-icon.icns
    cp -R fork/app-icon.icon assets/nightly/app-icon.icon
    xcrun actool assets/nightly/app-icon.icon \
      --compile assets/nightly \
      --app-icon app-icon \
      --output-partial-info-plist /dev/null \
      --target-device mac \
      --platform macosx \
      --minimum-deployment-target 26.0
    rm -f assets/nightly/app-icon.icns
    test -f assets/nightly/Assets.car
  fi
  cp assets/nightly/nightly-web-favicon.ico apps/web/public/favicon.ico
  cp assets/nightly/nightly-web-favicon-16x16.png apps/web/public/favicon-16x16.png
  cp assets/nightly/nightly-web-favicon-32x32.png apps/web/public/favicon-32x32.png
  cp assets/nightly/nightly-web-apple-touch-180.png apps/web/public/apple-touch-icon.png
  cp assets/nightly/nightly-web-icon-192x192.png apps/web/public/icon-192x192.png
  cp assets/nightly/nightly-web-icon-512x512.png apps/web/public/icon-512x512.png
}

resolve_vp() {
  local version node_ver pnpm_ver stamp
  version="$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)"
  node_ver="$(jq -r '.engines.node' package.json)"
  pnpm_ver="$(jq -r '.packageManager' package.json)"
  stamp="${version}|${node_ver}|${pnpm_ver}"
  echo "stamp=${stamp}" >> "$GITHUB_OUTPUT"
  if [[ -x "$HOME/.vite-plus/bin/vp" && "$(cat "$HOME/.vite-plus/.r5-stamp" 2>/dev/null || true)" == "$stamp" ]]; then
    echo "$HOME/.vite-plus/bin" >> "$GITHUB_PATH"
    "$HOME/.vite-plus/bin/vp" env use "$node_ver"
    echo "cached=true" >> "$GITHUB_OUTPUT"
  else
    echo "cached=false" >> "$GITHUB_OUTPUT"
  fi
}

install_workspace_deps() {
  mkdir -p "$HOME/.cache/r5-pnpm-store" "$HOME/.cache/r5-pnpm-metadata"
  pnpm_config_store_dir="$HOME/.cache/r5-pnpm-store" \
  pnpm_config_cache_dir="$HOME/.cache/r5-pnpm-metadata" \
  pnpm_config_prefer_offline=true \
    vp install "$@"
}

restore_rust_bin() {
  local key="$1"
  local target="$2"
  local cached="$HOME/.cache/r5-rust-bins/${key}"
  if [[ -f "$cached" ]]; then
    mkdir -p "$(dirname "$target")"
    cp "$cached" "$target"
    chmod +x "$target"
    return 0
  fi
  return 1
}

save_rust_bin() {
  local prefix="$1"
  local key="$2"
  local source="$3"
  mkdir -p "$HOME/.cache/r5-rust-bins"
  rm -f "$HOME/.cache/r5-rust-bins/${prefix}"*
  cp "$source" "$HOME/.cache/r5-rust-bins/${key}"
}

cmd="$1"
shift
"$cmd" "$@"
