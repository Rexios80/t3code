#!/usr/bin/env node
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const repoRoot = NodePath.resolve(process.argv[2] || process.cwd());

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
  ".xml",
  ".plist",
  ".nsh",
]);

const WALK_ROOTS = [
  "apps/desktop/src",
  "apps/desktop/gnome-extension",
  "apps/desktop/scripts",
  "apps/mobile/src",
  "apps/mobile/modules",
  "apps/mobile-nitro/src",
  "apps/mobile-nitro/Modules",
  "apps/mobile-nitro/android/app/src/main",
  "apps/mobile-nitro/ios",
  "apps/server/src",
  "apps/web/src",
  "packages/client-runtime/src",
  "packages/contracts/src",
  "packages/shared/src",
  "packages/ssh/src",
  "packages/tailscale/src",
];

const EXTRA_FILES = [
  "apps/desktop/gnome-extension/metadata.json",
  "apps/desktop/package.json",
  "apps/desktop/resources/installer.nsh",
  "apps/mobile/app.config.ts",
  "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets/text.svg",
  "apps/web/index.html",
  "apps/web/public/manifest.webmanifest",
  "apps/web/vite.config.ts",
  "apps/web/vite/desktopFrontend.ts",
];

const EXCLUDED_FILES = new Set([
  "apps/desktop/src/app/DesktopAppIdentity.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopUserData.ts",
]);

const I18N_APPS = ["desktop", "web", "mobile"];
const WRAPPED_WEB_BUNDLE_REL = "apps/mobile/src/features/wrapped/wrappedWebBundle.generated.json";

const T3_WORDMARK_PATH =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";

const R5_WORDMARK_PATH =
  "M29.977 56.000L17.876 33.774L13.288 33.774L13.288 56.000L0.000 56.000L0.000 0.000L21.356 0.000Q25.390 0.000 29.226 0.831Q33.062 1.661 36.107 3.638Q39.153 5.616 40.972 8.859Q42.791 12.102 42.791 16.927Q42.791 22.621 39.706 26.497Q36.621 30.373 31.164 32.034L45.797 56.000ZM29.424 17.164Q29.424 15.186 28.593 13.960Q27.763 12.734 26.458 12.062Q25.153 11.390 23.531 11.153Q21.910 10.915 20.407 10.915L13.209 10.915L13.209 23.966L19.616 23.966Q21.277 23.966 23.017 23.689Q24.757 23.412 26.181 22.701Q27.605 21.989 28.514 20.644Q29.424 19.299 29.424 17.164ZM93.867 37.492Q93.867 42.633 92.047 46.390Q90.228 50.147 87.183 52.599Q84.138 55.051 80.262 56.277Q76.386 57.503 72.273 57.503Q68.477 57.503 65.036 56.514Q61.595 55.525 58.788 53.706Q55.980 51.887 53.963 49.237Q51.946 46.588 50.997 43.266L63.098 39.548Q63.968 42.475 66.381 44.373Q68.793 46.271 72.115 46.271Q75.516 46.271 78.008 44.215Q80.499 42.158 80.499 38.124Q80.499 35.672 79.471 34.011Q78.443 32.350 76.821 31.362Q75.200 30.373 73.144 29.977Q71.087 29.582 69.031 29.582Q66.025 29.582 62.189 30.254Q58.353 30.927 55.347 32.034L56.692 0.000L91.019 0.000L91.019 11.390L68.477 11.390L68.002 20.249Q69.268 19.932 70.810 19.814Q72.353 19.695 73.618 19.695Q77.810 19.695 81.528 20.802Q85.245 21.910 87.974 24.164Q90.703 26.418 92.285 29.740Q93.867 33.062 93.867 37.492Z";

// Matches a word boundary OR immediately after a JS-escaped `\n` inside a string literal
// (e.g. `"Start\\nStarting\\nStarted\\na T3 thread"`).
const LEFT_BOUNDARY = "(?:(?<![A-Za-z0-9_])|(?<=\\\\n))";

const STANDALONE_T3_NOUNS = [
  "thread",
  "threads",
  "tool",
  "tools",
  "MCP tool",
  "server",
  "Server",
  "home",
  "team",
  "feedback",
  "desktop",
  "process",
  "system footprint",
  "operations",
  "backend descendant",
  "environment",
  "environments",
  "project file",
  "capability",
  "runtime policy",
  "runtime path",
  "turn",
  "worktree",
  "Nitro",
  "capture",
  "connection grace",
  "video audio session",
].join("|");

const STANDALONE_T3_VERBS = [
  "could not",
  "can't",
  "can’t",
  "cannot",
  "is installing",
  "did not record",
  "recorded",
  "wakes you",
  "accepted it",
  "requests zero data retention",
  "adds an overridable",
  "stops this action",
].join("|");

const PRESERVED_T3_FOLLOWING = "(?![- ](?:Connect|Chat|Tools|[Aa]ccount|relay|Code for GitHub)\\b)";

const RE_ARTICLE_T3_CODE = new RegExp(`${LEFT_BOUNDARY}([Aa]) T3 Code(?! for GitHub\\b)`, "g");
const RE_T3_CODE = new RegExp(`${LEFT_BOUNDARY}T3 Code(?! for GitHub\\b)`, "g");
const RE_T3_POSSESSIVE = new RegExp(`${LEFT_BOUNDARY}T3(['’])s\\b`, "g");
const RE_ARTICLE_T3_NOUN = new RegExp(`${LEFT_BOUNDARY}([Aa]) T3 (${STANDALONE_T3_NOUNS})\\b`, "g");
const RE_T3_NOUN = new RegExp(`${LEFT_BOUNDARY}T3 (${STANDALONE_T3_NOUNS})\\b`, "g");
const RE_T3_VERB = new RegExp(`${LEFT_BOUNDARY}T3 (${STANDALONE_T3_VERBS})\\b`, "g");
const RE_PREP_T3 = new RegExp(
  `${LEFT_BOUNDARY}(Open|Start|Restart|Run|run|use|in) T3\\b${PRESERVED_T3_FOLLOWING}`,
  "g",
);
const RE_LOCALIZED_T3 =
  /(?<![A-Za-z0-9_])T3(?![- ](?:Connect|Chat)\b)(?! Code for GitHub\b)(?! Tools\b)(?!CODE_)(?![A-Za-z0-9_])/g;

function shouldSkipDir(relDir, entryName) {
  if (
    entryName === "node_modules" ||
    entryName === "dist" ||
    entryName === "build" ||
    entryName === ".git"
  ) {
    return true;
  }
  if ((entryName === "ios" || entryName === "android") && relDir === "apps/mobile") {
    return true;
  }
  if (entryName === "Pods" || entryName === "nitrogen" || entryName === "xcuserdata") {
    return true;
  }
  return false;
}

function isTestFile(relPath) {
  return /(?:\.(?:test|spec|fixture|story)|TestHarness|testHarness|testkit)\.[cm]?[jt]sx?$/i.test(
    relPath,
  );
}

function dynamicPackageRoots() {
  const packagesDir = NodePath.join(repoRoot, "packages");
  if (!NodeFS.existsSync(packagesDir)) return [];
  const roots = [];
  for (const entry of NodeFS.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("provider-") || entry.name.startsWith("source-control-")) {
      const srcRel = `packages/${entry.name}/src`;
      if (NodeFS.existsSync(NodePath.join(repoRoot, srcRel))) {
        roots.push(srcRel);
      }
    }
  }
  return roots.sort();
}

function collectFiles() {
  const files = new Set();

  function walk(absDir, relDir) {
    if (!NodeFS.existsSync(absDir)) return;
    for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const nextAbs = NodePath.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipDir(relDir, entry.name)) continue;
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        if (EXCLUDED_FILES.has(nextRel) || isTestFile(nextRel)) continue;
        if (TEXT_EXTENSIONS.has(NodePath.extname(entry.name))) {
          files.add(nextRel);
        }
      }
    }
  }

  for (const root of [...WALK_ROOTS, ...dynamicPackageRoots()]) {
    walk(NodePath.join(repoRoot, root), root);
  }
  for (const extra of EXTRA_FILES) {
    if (NodeFS.existsSync(NodePath.join(repoRoot, extra))) {
      files.add(extra);
    }
  }
  return [...files].sort();
}

/**
 * Protects GT i18n `{ context: "..." }` metadata strings so changing translator context notes
 * never alters the catalog hash of unrelated messages (such as "Default" or "Add").
 */
function transformOutsideGtContext(line, transform) {
  if (!line.includes("context")) return transform(line);
  const saved = [];
  const masked = line.replace(
    /\bcontext\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g,
    (match) => {
      saved.push(match);
      return `__GT_CTX_${saved.length - 1}__`;
    },
  );
  let out = transform(masked);
  for (let i = 0; i < saved.length; i += 1) {
    out = out.replace(`__GT_CTX_${i}__`, saved[i]);
  }
  return out;
}

function brandEnglishProse(text) {
  if (!text.includes("T3")) return text;
  if (/unofficial fork/i.test(text) || /not affiliated with/i.test(text)) return text;
  return text
    .replace(RE_ARTICLE_T3_CODE, "$1n R5 Code")
    .replace(RE_T3_CODE, "R5 Code")
    .replace(RE_T3_POSSESSIVE, "R5$1s")
    .replace(RE_ARTICLE_T3_NOUN, "$1n R5 $2")
    .replace(RE_T3_NOUN, "R5 $1")
    .replace(RE_T3_VERB, "R5 $1")
    .replace(RE_PREP_T3, "$1 R5");
}

function brandLocalizedProse(text) {
  if (!text.includes("T3")) return text;
  if (/unofficial fork/i.test(text) || /not affiliated with/i.test(text)) return text;
  return text.replace(RE_LOCALIZED_T3, "R5");
}

function replaceT3PreservingCompat(source, relPath) {
  if (!source.includes("T3")) return source;
  const isOrchestrationInstructions =
    relPath === "packages/provider-core/src/server/orchestrationInstructions.ts";
  const isTransportErrors = relPath === "packages/client-runtime/src/errors/transport.ts";
  return source
    .split("\n")
    .map((line) => {
      if (!line.includes("T3")) return line;
      if (/unofficial fork/i.test(line) || /not affiliated with/i.test(line)) return line;
      // Preserve historical transcript stripping and digest compat lines in orchestrationInstructions.ts.
      if (
        isOrchestrationInstructions &&
        (line.includes("[T3 Code ") ||
          line.includes('signedWith("T3 Code"') ||
          line.includes("you are running in T3 Code") ||
          line.includes('.replaceAll("R5 ') ||
          line.includes('.replaceAll("an R5 '))
      ) {
        return line;
      }
      // Handled with a dual (R5|T3) regex in applyFileSpecificTransforms so older servers still match.
      if (isTransportErrors && line.includes("Unable to connect to the T3 server WebSocket")) {
        return line;
      }
      // Preserve legacy/upstream compat checks that explicitly name "T3 Code".
      if (
        (relPath === "apps/desktop/src/app/DesktopCliShim.ts" &&
          line.includes('includes("Written by T3 Code:")')) ||
        ((relPath === "apps/server/src/peer/PeerClientPairing.ts" ||
          relPath === "packages/client-runtime/src/accessMatrix.ts") &&
          (line.includes('startsWith("T3 Code · ")') ||
            line.includes('slice("T3 Code · ".length)') ||
            line.trim() === '? "T3 Code · "'))
      ) {
        return line;
      }
      return transformOutsideGtContext(line, brandEnglishProse);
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
  } else if (relPath === "apps/desktop/src/app/DesktopCliShim.ts") {
    // Keep updating shims written by earlier T3 Code builds as well as R5 Code builds.
    const from = "if (Option.isSome(existing) && !existing.value.includes(MARKER)) {";
    const to =
      'if (Option.isSome(existing) && !existing.value.includes(MARKER) && !existing.value.includes("Written by T3 Code:")) {';
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("DesktopCliShim.ts:legacyMarker");
    } else if (next.includes(to)) {
      anchors.add("DesktopCliShim.ts:legacyMarker");
    }
  } else if (relPath === "apps/server/src/peer/PeerClientPairing.ts") {
    // Recognize both R5 Code and official T3 Code peer-link prefixes.
    const from = `    const via = caller.label.startsWith(PeerLinks.LINK_CLIENT_NAME_PREFIX)
      ? caller.label.slice(PeerLinks.LINK_CLIENT_NAME_PREFIX.length)
      : caller.label;`;
    const to = `    const via = caller.label.startsWith(PeerLinks.LINK_CLIENT_NAME_PREFIX)
      ? caller.label.slice(PeerLinks.LINK_CLIENT_NAME_PREFIX.length)
      : caller.label.startsWith("T3 Code · ")
        ? caller.label.slice("T3 Code · ".length)
        : caller.label;`;
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("PeerClientPairing.ts:legacyPrefix");
    } else if (next.includes(to)) {
      anchors.add("PeerClientPairing.ts:legacyPrefix");
    }
  } else if (relPath === "packages/client-runtime/src/accessMatrix.ts") {
    // Recognize both R5 Code and existing/upstream T3 Code peer-link prefixes in Sharing & Access.
    const from = `  return session.subject === MCP_CLIENT_SUBJECT && label?.startsWith(LINKED_MACHINE_PREFIX)
    ? label.slice(LINKED_MACHINE_PREFIX.length).trim() || null
    : null;`;
    const to = `  if (session.subject !== MCP_CLIENT_SUBJECT || !label) return null;
  const prefix = label.startsWith(LINKED_MACHINE_PREFIX)
    ? LINKED_MACHINE_PREFIX
    : label.startsWith("T3 Code · ")
      ? "T3 Code · "
      : null;
  return prefix ? label.slice(prefix.length).trim() || null : null;`;
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("accessMatrix.ts:legacyPrefix");
    } else if (next.includes(to)) {
      anchors.add("accessMatrix.ts:legacyPrefix");
    }
  } else if (relPath === "packages/client-runtime/src/errors/transport.ts") {
    const from = "/Unable to connect to the T3 server WebSocket\\./i,";
    const to = "/Unable to connect to the (?:R5|T3) server WebSocket\\./i,";
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("transport.ts:websocketErrorPattern");
    } else if (next.includes(to)) {
      anchors.add("transport.ts:websocketErrorPattern");
    }
  } else if (relPath === "packages/client-runtime/src/githubStarPrompt.ts") {
    const from = 'const GITHUB_STAR_PROMPT_REPOSITORY = "pingdotgg/t3code";';
    const to = 'const GITHUB_STAR_PROMPT_REPOSITORY = "Rexios80/t3code";';
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("githubStarPrompt.ts:GITHUB_STAR_PROMPT_REPOSITORY");
    } else if (next.includes(to)) {
      anchors.add("githubStarPrompt.ts:GITHUB_STAR_PROMPT_REPOSITORY");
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
  } else if (relPath === "apps/web/src/components/desktopUpdate.logic.ts") {
    const from = 'const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "pingdotgg/t3code";';
    const to = 'const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "Rexios80/t3code";';
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("desktopUpdate.logic.ts:DEFAULT_DESKTOP_RELEASE_REPOSITORY");
    } else if (next.includes(to)) {
      anchors.add("desktopUpdate.logic.ts:DEFAULT_DESKTOP_RELEASE_REPOSITORY");
    }
  } else if (relPath === "apps/web/src/components/mcp/mcpApps.ts") {
    next = next.replaceAll("T3%20Code", "R5%20Code");
  } else if (relPath === "apps/desktop/gnome-extension/metadata.json") {
    next = next.replace(
      '"url": "https://github.com/pingdotgg/t3code"',
      '"url": "https://github.com/Rexios80/t3code"',
    );
  } else if (relPath === "apps/server/src/project/ManagedProjectFolders.ts") {
    next = next.replace(
      '"Created in [R5 Code](https://t3.codes)."',
      '"Created in [R5 Code](https://github.com/Rexios80/t3code)."',
    );
  } else if (relPath === "apps/server/src/provider/codexAuthCallback.raw.html") {
    next = next.replaceAll("<strong>T3</strong> Code", "<strong>R5</strong> Code");
  } else if (relPath === "packages/provider-core/src/server/orchestrationInstructions.ts") {
    // Emit `[R5 Code <hash>]` for new envelopes while still unwrapping historical `[T3 Code <hash>]` transcripts.
    const signedDecl = [
      "const signed = (guidance: string) =>",
      '  `${guidance}\\n\\n[T3 Code ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;',
    ].join("\n");
    const signedDeclBranded = [
      "const signedWith = (brand: string, guidance: string) =>",
      '  `${guidance}\\n\\n[${brand} ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;',
      'const signed = (guidance: string) => signedWith("R5 Code", guidance);',
    ].join("\n");
    const guidanceCheck = [
      '  const guidanceEnd = block.lastIndexOf("\\n\\n[T3 Code ", blockEnd);',
      "  if (guidanceEnd === -1 || block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd))) {",
      "    return undefined;",
      "  }",
    ].join("\n");
    const guidanceCheckBranded = [
      "  const guidanceEnd = Math.max(",
      '    block.lastIndexOf("\\n\\n[R5 Code ", blockEnd),',
      '    block.lastIndexOf("\\n\\n[T3 Code ", blockEnd),',
      "  );",
      "  if (",
      "    guidanceEnd === -1 ||",
      "    (block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd)) &&",
      '      block.slice(0, blockEnd) !== signedWith("T3 Code", block.slice(0, guidanceEnd)))',
      "  ) {",
      "    return undefined;",
      "  }",
    ].join("\n");
    if (next.includes(signedDecl)) {
      next = next.replace(signedDecl, signedDeclBranded);
    }
    if (next.includes(guidanceCheck)) {
      next = next.replace(guidanceCheck, guidanceCheckBranded);
    }
    if (
      next.includes('const signed = (guidance: string) => signedWith("R5 Code", guidance);') &&
      next.includes('block.lastIndexOf("\\n\\n[R5 Code ", blockEnd)')
    ) {
      anchors.add("orchestrationInstructions.ts:signedEnvelope");
    }

    // Strip both R5 Code and historical T3 Code runtime/feedback blocks so old sessions still replay cleanly.
    const runtimeDecl =
      'const T3_RUNTIME_START = "<runtime_info>In case you\'re asked: you are running in T3 Code";';
    const runtimeDeclBranded = [
      "const T3_RUNTIME_STARTS = [",
      '  "<runtime_info>In case you\'re asked: you are running in R5 Code",',
      '  "<runtime_info>In case you\'re asked: you are running in T3 Code",',
      "];",
    ].join("\n");
    const feedbackDecl =
      'const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS).filter((line) => line !== "");';
    const feedbackDeclBranded = [
      "const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS)",
      '  .filter((line) => line !== "")',
      "  .flatMap((line) => {",
      "    const legacy = line",
      '      .replaceAll("R5 Code", "T3 Code")',
      '      .replaceAll("R5 feedback", "T3 feedback")',
      '      .replaceAll("an R5 tool", "a T3 tool")',
      '      .replaceAll("an R5 capability", "a T3 capability");',
      "    return legacy === line ? [line] : [line, legacy];",
      "  });",
    ].join("\n");
    if (next.includes(runtimeDecl)) {
      next = next
        .replace(runtimeDecl, runtimeDeclBranded)
        .replace(
          "if (!text.startsWith(T3_RUNTIME_START)) return false;",
          "if (!T3_RUNTIME_STARTS.some((prefix) => text.startsWith(prefix))) return false;",
        )
        .replace(
          "return T3_PROMPT_START.test(text) || text.includes(T3_RUNTIME_START);",
          "return T3_PROMPT_START.test(text) || T3_RUNTIME_STARTS.some((prefix) => text.includes(prefix));",
        )
        .replace(
          "const start = text.lastIndexOf(T3_RUNTIME_START);",
          "const start = Math.max(...T3_RUNTIME_STARTS.map((prefix) => text.lastIndexOf(prefix)));",
        );
    }
    if (next.includes(feedbackDecl)) {
      next = next.replace(feedbackDecl, feedbackDeclBranded);
    }
    if (
      next.includes("const T3_RUNTIME_STARTS = [") &&
      next.includes('.replaceAll("R5 feedback", "T3 feedback")')
    ) {
      anchors.add("orchestrationInstructions.ts:T3_RUNTIME_STARTS");
    }
  } else if (relPath === "apps/web/src/components/sidebar/SidebarChrome.tsx") {
    next = next.replaceAll('<T3Wordmark aria-label="T3"', '<T3Wordmark aria-label="R5"');
  } else if (relPath === "apps/web/src/components/chat/ThreadDetailsMachineLoad.tsx") {
    next = next.replaceAll(
      '<span className="shrink-0 text-3xs text-muted-foreground">T3</span>',
      '<span className="shrink-0 text-3xs text-muted-foreground">R5</span>',
    );
  } else if (relPath === "apps/mobile/src/features/settings/SettingsThreadRowsRouteScreen.tsx") {
    next = next.replace(
      'projectIcon: { kind: "monogram", text: "T3", color: "blue" }',
      'projectIcon: { kind: "monogram", text: "R5", color: "blue" }',
    );
  } else if (relPath === "packages/client-runtime/src/threadRowPreviewThreads.ts") {
    next = next
      .replace(
        'project("preview-project-app", "t3code", "T3", "blue")',
        'project("preview-project-app", "r5code", "R5", "blue")',
      )
      .replaceAll("pingdotgg/t3code", "Rexios80/t3code");
  } else if (
    relPath === "apps/mobile/src/widgets/subscriptionUsageSnapshot.ts" ||
    relPath === "apps/mobile-nitro/src/widgets/subscriptionUsageSnapshot.ts"
  ) {
    next = next.replaceAll('app: "T3"', 'app: "R5"');
  } else if (
    relPath === "apps/mobile/src/features/wrapped/WrappedRouteScreen.tsx" ||
    relPath === "apps/mobile-nitro/src/features/wrapped/WrappedStoryView.tsx"
  ) {
    next = next.replaceAll("t3-code-wrapped-", "r5-code-wrapped-");
  } else if (relPath === "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets/text.svg") {
    const from = `<path d="${T3_WORDMARK_PATH}" fill="white"/>`;
    const to = `<g transform="translate(17.07 35.25)"><path d="${R5_WORDMARK_PATH}" fill="white"/></g>`;
    if (next.includes(from)) {
      next = next.replace(from, to);
      anchors.add("mobile-nitro:AppIcon.text.svg");
    } else if (next.includes(to)) {
      anchors.add("mobile-nitro:AppIcon.text.svg");
    }
  }

  return next;
}

function stableStringify(node) {
  if (node === undefined) return undefined;
  if (node === null) return "null";
  if (typeof node === "number") return Number.isFinite(node) ? `${node}` : "null";
  if (typeof node !== "object") return JSON.stringify(node);
  if (Array.isArray(node)) {
    let out = "[";
    for (let i = 0; i < node.length; i += 1) {
      if (i) out += ",";
      out += stableStringify(node[i]) || "null";
    }
    return `${out}]`;
  }
  const keys = Object.keys(node).sort();
  let out = "";
  for (const key of keys) {
    const value = stableStringify(node[key]);
    if (!value) continue;
    if (out) out += ",";
    out += `${JSON.stringify(key)}:${value}`;
  }
  return `{${out}}`;
}

function isGtVariable(child) {
  return Boolean(child && typeof child === "object" && typeof child.v === "string");
}

function sanitizeJsxChild(child) {
  if (child && typeof child === "object") {
    if (isGtVariable(child)) {
      return { ...(child.k ? { k: child.k } : {}), v: child.v };
    }
    const next = {};
    if ("c" in child && child.c) next.c = sanitizeJsxChildren(child.c);
    if ("d" in child) {
      const gt = child.d;
      if (gt?.b) {
        next.b = Object.fromEntries(
          Object.entries(gt.b).map(([k, v]) => [k, sanitizeJsxChildren(v)]),
        );
      }
      if (gt?.t) next.t = gt.t;
    }
    return next;
  }
  return child;
}

function sanitizeJsxChildren(value) {
  return Array.isArray(value) ? value.map(sanitizeJsxChild) : sanitizeJsxChild(value);
}

function hashGtSource(source, dataFormat) {
  const payload = {
    source: dataFormat === "JSX" ? sanitizeJsxChildren(source) : source,
    dataFormat,
  };
  return NodeCrypto.createHash("sha256")
    .update(stableStringify(payload))
    .digest("hex")
    .slice(0, 16);
}

function transformMessageTree(node, transformStr) {
  if (typeof node === "string") return transformStr(node);
  if (!Array.isArray(node)) return node;
  return node.map((part) => {
    if (typeof part === "string") return transformStr(part);
    if (Array.isArray(part)) {
      // Variable placeholder `["varName"]` or formatted variable `["varName", "number", ...]`
      // vs. `["varName", "select"|"plural", { branchKey: branchTree }]`.
      if (
        part.length >= 3 &&
        (part[1] === "select" || part[1] === "plural") &&
        part[2] &&
        typeof part[2] === "object" &&
        !Array.isArray(part[2])
      ) {
        const branches = Object.fromEntries(
          Object.entries(part[2]).map(([branchKey, branchValue]) => [
            branchKey,
            transformMessageTree(branchValue, transformStr),
          ]),
        );
        return [part[0], part[1], branches, ...part.slice(3)];
      }
      return part;
    }
    return part;
  });
}

function transformJsxTree(node, transformStr) {
  if (typeof node === "string") return transformStr(node);
  if (Array.isArray(node)) return node.map((child) => transformJsxTree(child, transformStr));
  if (node && typeof node === "object") {
    const next = { ...node };
    if ("c" in next && next.c !== undefined) {
      next.c = transformJsxTree(next.c, transformStr);
    }
    if (next.d && typeof next.d === "object" && next.d.b && typeof next.d.b === "object") {
      next.d = {
        ...next.d,
        b: Object.fromEntries(
          Object.entries(next.d.b).map(([k, v]) => [k, transformJsxTree(v, transformStr)]),
        ),
      };
    }
    return next;
  }
  return node;
}

function detectGtFormat(key, value) {
  if (hashGtSource(value, "MESSAGE_TREE") === key) return "MESSAGE_TREE";
  if (hashGtSource(value, "JSX") === key) return "JSX";
  return null;
}

function brandI18nCatalogs(anchors) {
  let modifiedCount = 0;
  let webKeyMap = new Map();

  for (const app of I18N_APPS) {
    const dirRel = `apps/${app}/src/i18n/translations`;
    const dirAbs = NodePath.join(repoRoot, dirRel);
    const enPath = NodePath.join(dirAbs, "en.json");
    if (!NodeFS.existsSync(enPath)) continue;

    const enRaw = NodeFS.readFileSync(enPath, "utf8");
    const enData = JSON.parse(enRaw);
    const keyMap = new Map();
    const formatMap = new Map();
    const nextEn = {};

    for (const [oldKey, oldValue] of Object.entries(enData)) {
      const format = detectGtFormat(oldKey, oldValue);
      const isJsx = format === "JSX";
      const nextValue = isJsx
        ? transformJsxTree(oldValue, brandEnglishProse)
        : transformMessageTree(oldValue, brandEnglishProse);
      const changed = JSON.stringify(nextValue) !== JSON.stringify(oldValue);

      if (changed && format !== null) {
        const newKey = hashGtSource(nextValue, format);
        keyMap.set(oldKey, newKey);
        formatMap.set(oldKey, format);
        nextEn[newKey] = nextValue;
      } else {
        nextEn[oldKey] = changed ? nextValue : oldValue;
      }
    }

    if (keyMap.size > 0 || JSON.stringify(nextEn) !== JSON.stringify(enData)) {
      anchors.add(`i18n:${app}`);
    } else if (enRaw.includes("R5 Code")) {
      anchors.add(`i18n:${app}`);
    }

    const nextEnRaw = `${JSON.stringify(nextEn, null, 2)}\n`;
    if (nextEnRaw !== enRaw) {
      NodeFS.writeFileSync(enPath, nextEnRaw, "utf8");
      modifiedCount += 1;
    }

    for (const entry of NodeFS.readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "en.json") continue;
      const locPath = NodePath.join(dirAbs, entry.name);
      const locRaw = NodeFS.readFileSync(locPath, "utf8");
      const locData = JSON.parse(locRaw);
      const nextLoc = {};

      for (const [oldKey, oldValue] of Object.entries(locData)) {
        if (keyMap.has(oldKey)) {
          const newKey = keyMap.get(oldKey);
          const isJsx = formatMap.get(oldKey) === "JSX";
          const nextValue = isJsx
            ? transformJsxTree(oldValue, brandLocalizedProse)
            : transformMessageTree(oldValue, brandLocalizedProse);
          nextLoc[newKey] = nextValue;
        } else {
          // Some translations insert "T3 Code" even when English didn't (e.g. de.json f932a5c20cca3fa7).
          const isJsx = Array.isArray(oldValue)
            ? oldValue.some((part) => part && typeof part === "object" && !Array.isArray(part))
            : Boolean(oldValue && typeof oldValue === "object");
          const brandT3CodeOnly = (text) =>
            text.includes("T3 Code") ? text.replace(RE_T3_CODE, "R5 Code") : text;
          nextLoc[oldKey] = isJsx
            ? transformJsxTree(oldValue, brandT3CodeOnly)
            : transformMessageTree(oldValue, brandT3CodeOnly);
        }
      }

      const nextLocRaw = `${JSON.stringify(nextLoc, null, 2)}\n`;
      if (nextLocRaw !== locRaw) {
        NodeFS.writeFileSync(locPath, nextLocRaw, "utf8");
        modifiedCount += 1;
      }
    }

    if (app === "web") {
      webKeyMap = keyMap;
    }
  }

  return { modifiedCount, webKeyMap };
}

function brandWrappedWebBundle(webKeyMap) {
  const absPath = NodePath.join(repoRoot, WRAPPED_WEB_BUNDLE_REL);
  if (!NodeFS.existsSync(absPath)) return 0;

  const original = NodeFS.readFileSync(absPath, "utf8");
  const bundle = JSON.parse(original);

  if (typeof bundle.js === "string") {
    // Only rewrite explicit "T3 Code" copy and artwork paths in the minified JS bundle;
    // never touch standalone `T3` identifiers because the minifier uses `T3` as a variable name.
    bundle.js = bundle.js
      .replace(RE_ARTICLE_T3_CODE, "$1n R5 Code")
      .replace(RE_T3_CODE, "R5 Code")
      .replaceAll("t3-code-wrapped-", "r5-code-wrapped-")
      .replaceAll(T3_WORDMARK_PATH, R5_WORDMARK_PATH)
      .replaceAll("{x:15.5309,y:37,w:94.3941,h:56,paths:", "{x:0,y:0,w:93.8667,h:56,paths:");
  }

  if (bundle.translations && typeof bundle.translations === "object") {
    for (const [locale, serialized] of Object.entries(bundle.translations)) {
      if (typeof serialized !== "string") continue;
      const parsed = JSON.parse(serialized);
      const next = {};
      for (const [oldKey, oldValue] of Object.entries(parsed)) {
        const newKey = webKeyMap.get(oldKey) ?? oldKey;
        const nextValue =
          typeof oldValue === "string"
            ? brandLocalizedProse(oldValue)
            : transformJsxTree(oldValue, brandLocalizedProse);
        next[newKey] = nextValue;
      }
      bundle.translations[locale] = JSON.stringify(next);
    }
  }

  const updated = `${JSON.stringify(bundle, null, 2)}\n`;
  if (updated !== original) {
    NodeFS.writeFileSync(absPath, updated, "utf8");
    return 1;
  }
  return 0;
}

const REQUIRED_ANCHORS = [
  "app.config.ts:androidAdaptiveBackgroundColor",
  "app.config.ts:androidAdaptiveBackgroundImage",
  "app.config.ts:androidNotificationColor",
  "DesktopStartupRecovery.ts:RELEASES_URL",
  "DesktopCliShim.ts:legacyMarker",
  "PeerClientPairing.ts:legacyPrefix",
  "accessMatrix.ts:legacyPrefix",
  "transport.ts:websocketErrorPattern",
  "githubStarPrompt.ts:GITHUB_STAR_PROMPT_REPOSITORY",
  "branding.ts:DESKTOP_DOWNLOAD_URL",
  "bootError.ts:DOWNLOAD_URL",
  "desktopUpdate.logic.ts:DEFAULT_DESKTOP_RELEASE_REPOSITORY",
  "orchestrationInstructions.ts:signedEnvelope",
  "orchestrationInstructions.ts:T3_RUNTIME_STARTS",
  "mobile-nitro:AppIcon.text.svg",
  "i18n:desktop",
  "i18n:web",
  "i18n:mobile",
];

function main() {
  const files = collectFiles();
  const anchors = new Set();
  let modifiedCount = 0;

  for (const relPath of files) {
    const absPath = NodePath.join(repoRoot, relPath);
    const original = NodeFS.readFileSync(absPath, "utf8");
    let updated = replaceT3PreservingCompat(original, relPath);
    updated = applyFileSpecificTransforms(relPath, updated, anchors);
    if (updated !== original) {
      NodeFS.writeFileSync(absPath, updated, "utf8");
      modifiedCount += 1;
    }
  }

  const i18nResult = brandI18nCatalogs(anchors);
  modifiedCount += i18nResult.modifiedCount;
  modifiedCount += brandWrappedWebBundle(i18nResult.webKeyMap);

  const missingAnchors = REQUIRED_ANCHORS.filter((key) => !anchors.has(key));
  if (missingAnchors.length > 0) {
    console.error(
      `apply-branding.mjs: missing expected branding anchors (upstream may have refactored these files):\n- ${missingAnchors.join("\n- ")}`,
    );
    process.exit(1);
  }

  console.log(
    `apply-branding.mjs: branded ${modifiedCount} file(s) across ${files.length} scanned (+ i18n catalogs & wrapped bundle).`,
  );
}

main();
