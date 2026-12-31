import * as Schema from "effect/Schema";
import {
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const LSP_PATH_MAX_LENGTH = 4096;
const LSP_CONTENTS_MAX_LENGTH = 2 * 1024 * 1024;

export const LspPositionInput = Schema.Struct({
  cwd: NonBlankString.check(Schema.isMaxLength(LSP_PATH_MAX_LENGTH)),
  /** Workspace-relative path or absolute host path (for definitions inside SDKs/dependencies). */
  filePath: NonBlankString.check(Schema.isMaxLength(LSP_PATH_MAX_LENGTH)),
  /** 0-based line index. */
  line: NonNegativeInt,
  /** 0-based UTF-16 character offset. */
  character: NonNegativeInt,
  /** Optional unsaved editor text so the language server reflects local edits. */
  contents: Schema.optional(Schema.String.check(Schema.isMaxLength(LSP_CONTENTS_MAX_LENGTH))),
});
export type LspPositionInput = typeof LspPositionInput.Type;

export const LspHoverResult = Schema.Struct({
  markdown: Schema.NullOr(Schema.String),
});
export type LspHoverResult = typeof LspHoverResult.Type;

export const LspLocation = Schema.Struct({
  /** Workspace-relative path when inside `cwd`, or absolute path for external/SDK files. */
  filePath: TrimmedNonEmptyString,
  /** 1-based line number suitable for opening directly in the file viewer. */
  line: PositiveInt,
  /** 0-based UTF-16 start column. */
  character: NonNegativeInt,
  /** Trimmed source line preview for references/picker lists. */
  preview: Schema.optional(Schema.String),
});
export type LspLocation = typeof LspLocation.Type;

export const LspLocationsResult = Schema.Struct({
  locations: Schema.Array(LspLocation),
});
export type LspLocationsResult = typeof LspLocationsResult.Type;

export const LspOperation = Schema.Literals(["hover", "definition", "references"]);
export type LspOperation = typeof LspOperation.Type;

export class LspError extends Schema.TaggedError<LspError>()("LspError", {
  operation: LspOperation,
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type LspLanguageFamily =
  | "typescript"
  | "dart"
  | "rust"
  | "go"
  | "python"
  | "swift"
  | "clang"
  | "kotlin"
  | "java"
  | "zig"
  | "ruby"
  | "csharp"
  | "php"
  | "lua"
  | "shell"
  | "svelte"
  | "vue"
  | "astro";

export interface LspLanguageSpec {
  readonly family: LspLanguageFamily;
  readonly languageId: string;
}

const LSP_LANGUAGE_BY_EXTENSION: Readonly<Record<string, LspLanguageSpec>> = {
  ".ts": { family: "typescript", languageId: "typescript" },
  ".mts": { family: "typescript", languageId: "typescript" },
  ".cts": { family: "typescript", languageId: "typescript" },
  ".tsx": { family: "typescript", languageId: "typescriptreact" },
  ".js": { family: "typescript", languageId: "javascript" },
  ".mjs": { family: "typescript", languageId: "javascript" },
  ".cjs": { family: "typescript", languageId: "javascript" },
  ".jsx": { family: "typescript", languageId: "javascriptreact" },
  ".dart": { family: "dart", languageId: "dart" },
  ".rs": { family: "rust", languageId: "rust" },
  ".go": { family: "go", languageId: "go" },
  ".py": { family: "python", languageId: "python" },
  ".pyi": { family: "python", languageId: "python" },
  ".swift": { family: "swift", languageId: "swift" },
  ".c": { family: "clang", languageId: "c" },
  ".h": { family: "clang", languageId: "c" },
  ".cc": { family: "clang", languageId: "cpp" },
  ".cpp": { family: "clang", languageId: "cpp" },
  ".cxx": { family: "clang", languageId: "cpp" },
  ".hh": { family: "clang", languageId: "cpp" },
  ".hpp": { family: "clang", languageId: "cpp" },
  ".hxx": { family: "clang", languageId: "cpp" },
  ".m": { family: "clang", languageId: "objective-c" },
  ".mm": { family: "clang", languageId: "objective-cpp" },
  ".kt": { family: "kotlin", languageId: "kotlin" },
  ".kts": { family: "kotlin", languageId: "kotlin" },
  ".java": { family: "java", languageId: "java" },
  ".zig": { family: "zig", languageId: "zig" },
  ".rb": { family: "ruby", languageId: "ruby" },
  ".cs": { family: "csharp", languageId: "csharp" },
  ".php": { family: "php", languageId: "php" },
  ".lua": { family: "lua", languageId: "lua" },
  ".sh": { family: "shell", languageId: "shellscript" },
  ".bash": { family: "shell", languageId: "shellscript" },
  ".zsh": { family: "shell", languageId: "shellscript" },
  ".svelte": { family: "svelte", languageId: "svelte" },
  ".vue": { family: "vue", languageId: "vue" },
  ".astro": { family: "astro", languageId: "astro" },
};

export function detectLspLanguage(filePath: string): LspLanguageSpec | null {
  const dotIndex = filePath.lastIndexOf(".");
  if (dotIndex === -1) return null;
  const slashIndex = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (dotIndex < slashIndex) return null;
  return LSP_LANGUAGE_BY_EXTENSION[filePath.slice(dotIndex).toLowerCase()] ?? null;
}

export function isLspSupportedFilePath(filePath: string): boolean {
  return detectLspLanguage(filePath) !== null;
}
