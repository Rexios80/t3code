#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(process.argv[2] || process.cwd());

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".html",
  ".webmanifest",
  ".swift",
  ".kt",
  ".java",
]);

const WALK_ROOTS = [
  "apps/desktop/src",
  "apps/mobile/src",
  "apps/mobile/modules",
  "apps/mobile-nitro/src",
  "apps/server/src/cloud",
  "apps/web/src",
  "packages/client-runtime/src",
];

const EXTRA_FILES = [
  "apps/mobile/app.config.ts",
  "apps/web/index.html",
  "apps/web/public/manifest.webmanifest",
  "apps/web/vite.config.ts",
];

const EXCLUDED_FILES = new Set([
  "apps/desktop/src/app/DesktopAppIdentity.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopUserData.ts",
]);

function shouldSkipDir(relDir, entryName) {
  if (entryName === "node_modules" || entryName === "dist" || entryName === "build" || entryName === ".git") {
    return true;
  }
  if (entryName === "i18n" && (relDir === "apps/web/src" || relDir === "apps/mobile/src")) {
    return true;
  }
  if ((entryName === "ios" || entryName === "android") && relDir === "apps/mobile") {
    return true;
  }
  return false;
}

function isTestFile(relPath) {
  return /(\.(test|spec)|TestHarness)\.[cm]?[jt]sx?$/.test(relPath);
}

function collectFiles() {
  const files = new Set();

  function walk(absDir, relDir) {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const nextAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipDir(relDir, entry.name)) continue;
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        if (EXCLUDED_FILES.has(nextRel) || isTestFile(nextRel)) continue;
        if (TEXT_EXTENSIONS.has(path.extname(entry.name))) {
          files.add(nextRel);
        }
      }
    }
  }

  for (const root of WALK_ROOTS) {
    walk(path.join(repoRoot, root), root);
  }
  for (const extra of EXTRA_FILES) {
    if (fs.existsSync(path.join(repoRoot, extra))) {
      files.add(extra);
    }
  }
  return [...files].sort();
}

function replaceT3CodePreservingDisclaimers(source) {
  if (!source.includes("T3 Code")) return source;
  return source
    .split("\n")
    .map((line) => {
      if (!line.includes("T3 Code")) return line;
      if (/unofficial fork/i.test(line)) return line;
      return line.replaceAll("T3 Code", "R5 Code");
    })
    .join("\n");
}

function applyFileSpecificTransforms(relPath, content, anchors) {
  let next = content;

  if (relPath === "apps/mobile/app.config.ts") {
    const replacements = [
      [
        'androidAdaptiveBackgroundColor: "#000000"',
        'androidAdaptiveBackgroundColor: "#0B102E"',
        "app.config.ts:androidAdaptiveBackgroundColor",
      ],
      [
        "androidAdaptiveBackgroundImage: undefined",
        'androidAdaptiveBackgroundImage: "./assets/android-icon-background-nightly.png"',
        "app.config.ts:androidAdaptiveBackgroundImage",
      ],
      [
        'androidNotificationColor: "#FFFFFF"',
        'androidNotificationColor: "#63E6BE"',
        "app.config.ts:androidNotificationColor",
      ],
    ];
    for (const [from, to, key] of replacements) {
      if (next.includes(from)) {
        next = next.replace(from, to);
        anchors.add(key);
      } else if (next.includes(to)) {
        anchors.add(key);
      }
    }
  } else if (relPath === "apps/desktop/src/app/DesktopStartupRecovery.ts") {
    const from = 'const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";';
    const to = 'const RELEASES_URL = "https://github.com/Rexios80/t3code/releases";';
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("DesktopStartupRecovery.ts:RELEASES_URL");
    } else if (next.includes(to)) {
      anchors.add("DesktopStartupRecovery.ts:RELEASES_URL");
    }
  } else if (relPath === "apps/web/src/branding.ts") {
    const from = 'export const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";';
    const to = 'export const DESKTOP_DOWNLOAD_URL = "https://github.com/Rexios80/t3code/releases";';
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("branding.ts:DESKTOP_DOWNLOAD_URL");
    } else if (next.includes(to)) {
      anchors.add("branding.ts:DESKTOP_DOWNLOAD_URL");
    }
  } else if (relPath === "apps/web/src/lib/bootError.ts") {
    next = next.replace(
      'const DOWNLOAD_URL = "https://t3.codes/download";',
      'const DOWNLOAD_URL = "https://github.com/Rexios80/t3code/releases";',
    );
    next = next.replace(
      'const ISSUE_URL = "https://github.com/pingdotgg/t3code/issues/new";',
      'const ISSUE_URL = "https://github.com/Rexios80/t3code/issues/new";',
    );
    next = next.replace(
      "nightly ? `${DOWNLOAD_URL}?channel=nightly` : DOWNLOAD_URL,",
      "DOWNLOAD_URL,",
    );
    if (next.includes('const DOWNLOAD_URL = "https://github.com/Rexios80/t3code/releases";')) {
      anchors.add("bootError.ts:DOWNLOAD_URL");
    }
  } else if (relPath === "apps/web/src/components/sidebar/SidebarChrome.tsx") {
    next = next.replaceAll('<T3Wordmark aria-label="T3"', '<T3Wordmark aria-label="R5"');
  } else if (relPath === "apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.tsx") {
    next = next.replaceAll("the T3 team", "the R5 team");
  } else if (relPath === "apps/mobile/src/features/threads/FeedbackRequestCard.tsx") {
    next = next.replaceAll("the T3 team", "the R5 team");
  } else if (relPath === "apps/mobile/src/features/settings/SettingsThreadRowsRouteScreen.tsx") {
    next = next.replace(
      'projectIcon: { kind: "monogram", text: "T3", color: "blue" }',
      'projectIcon: { kind: "monogram", text: "R5", color: "blue" }',
    );
  } else if (
    relPath === "apps/mobile/src/widgets/SubscriptionUsage.tsx" ||
    relPath === "apps/mobile/src/widgets/SubscriptionUsage.android.tsx"
  ) {
    next = next
      .replaceAll("Open T3 to refresh", "Open R5 to refresh")
      .replaceAll("Open T3 to connect", "Open R5 to connect")
      .replaceAll('"Open T3"', '"Open R5"')
      .replaceAll("Tap to connect in T3", "Tap to connect in R5")
      .replaceAll("more in T3", "more in R5");
  } else if (relPath === "apps/mobile/src/widgets/subscriptionUsageSnapshot.ts") {
    next = next.replaceAll('app: "T3"', 'app: "R5"');
  }

  return next;
}

const REQUIRED_ANCHORS = [
  "app.config.ts:androidAdaptiveBackgroundColor",
  "app.config.ts:androidAdaptiveBackgroundImage",
  "app.config.ts:androidNotificationColor",
  "DesktopStartupRecovery.ts:RELEASES_URL",
  "branding.ts:DESKTOP_DOWNLOAD_URL",
  "bootError.ts:DOWNLOAD_URL",
];

function main() {
  const files = collectFiles();
  const anchors = new Set();
  let modifiedCount = 0;

  for (const relPath of files) {
    const absPath = path.join(repoRoot, relPath);
    const original = fs.readFileSync(absPath, "utf8");
    let updated = replaceT3CodePreservingDisclaimers(original);
    updated = applyFileSpecificTransforms(relPath, updated, anchors);
    if (updated !== original) {
      fs.writeFileSync(absPath, updated, "utf8");
      modifiedCount += 1;
    }
  }

  const missingAnchors = REQUIRED_ANCHORS.filter((key) => !anchors.has(key));
  if (missingAnchors.length > 0) {
    console.error(
      `apply-branding.mjs: missing expected branding anchors (upstream may have refactored these files):\n- ${missingAnchors.join("\n- ")}`,
    );
    process.exit(1);
  }

  console.log(`apply-branding.mjs: branded ${modifiedCount} file(s) across ${files.length} scanned.`);
}

main();
