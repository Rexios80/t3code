const MARKDOWN_LANGUAGES = new Set(["markdown", "md", "mdc", "mdx"]);

const TRIPLE_SINGLE_AND_DOUBLE_LANGUAGES = new Set([
  "coffee",
  "coffeescript",
  "dart",
  "elixir",
  "ex",
  "exs",
  "gd",
  "gdscript",
  "gradle",
  "groovy",
  "gsh",
  "gvy",
  "gy",
  "nextflow",
  "nextflow-groovy",
  "nf",
  "py",
  "python",
  "toml",
]);

const TRIPLE_DOUBLE_ONLY_LANGUAGES = new Set([
  "c#",
  "cs",
  "csharp",
  "java",
  "jl",
  "julia",
  "kotlin",
  "kt",
  "kts",
  "nim",
  "sbt",
  "sc",
  "scala",
  "swift",
]);

const HASH_COMMENT_LANGUAGES = new Set([
  "coffee",
  "coffeescript",
  "elixir",
  "ex",
  "exs",
  "gd",
  "gdscript",
  "jl",
  "julia",
  "nim",
  "py",
  "python",
  "toml",
]);

const PYTHON_STRING_PREFIX_LANGUAGES = new Set(["py", "python"]);
const RAW_R_STRING_PREFIX_LANGUAGES = new Set(["dart", "gd", "gdscript", "nim"]);

interface MarkdownFence {
  readonly lineIndex: number;
  readonly char: "`" | "~";
  readonly length: number;
  readonly isBare: boolean;
}

const PYTHON_STRING_PREFIX_REGEX = /(?:^|[\s=([{,:+])(?:[rfbu]|rf|fr|rb|br)$/i;
const RAW_R_STRING_PREFIX_REGEX = /(?:^|[\s=([{,:+])r$/i;
const STRONG_OPEN_BEFORE_TRIPLE_REGEX =
  /(?:[=([{,+]|=>|->|(?:^|[\s;({[])(?:return|yield|throw|raise|assert|print|in|not|and|or|else|elif|case|when|@doc))$/;
const STRONG_CLOSE_AFTER_TRIPLE_REGEX = /^(?:[;,)\]}]|[+%]=?|[=!]=|\.[A-Za-z_])/;
const PREV_LINE_OPENER_REGEX = /(?:[=([{,+:]|=>|->|\b(?:return|yield))$/;
const CLOSING_PUNCT_AFTER_REGEX = /^[;,)\]}]/;
const MARKDOWN_SUBHEADING_REGEX = /^#{2,6}[ \t]/;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 13;
}

function parseMarkdownFence(line: string, lineIndex: number): MarkdownFence | null {
  let cursor = 0;
  const maxIndent = Math.min(3, line.length);
  while (cursor < maxIndent && line.charCodeAt(cursor) === 32) cursor += 1;
  const char = line[cursor];
  if (char !== "`" && char !== "~") return null;

  const markerStart = cursor;
  while (cursor < line.length && line[cursor] === char) cursor += 1;
  const length = cursor - markerStart;
  if (length < 3) return null;

  let hasInfo = false;
  for (let index = cursor; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (char === "`" && code === 96) {
      // CommonMark forbids backticks in backtick fence info strings (e.g. inline ```` ```foo``` ````).
      return null;
    }
    if (!isWhitespaceCode(code)) hasInfo = true;
  }

  return { lineIndex, char, length, isBare: !hasInfo };
}

function simulateMarkdownFences(
  fences: ReadonlyArray<MarkdownFence>,
  initialOpen: { readonly char: "`" | "~"; readonly length: number } | null,
): { readonly swallowedInfoFences: number; readonly unclosedAtEnd: boolean } {
  let open = initialOpen;
  let swallowedInfoFences = 0;
  for (const fence of fences) {
    if (open === null) {
      open = { char: fence.char, length: fence.length };
    } else if (fence.isBare && fence.char === open.char && fence.length >= open.length) {
      open = null;
    } else if (!fence.isBare) {
      swallowedInfoFences += 1;
    }
  }
  return { swallowedInfoFences, unclosedAtEnd: open !== null };
}

function getMarkdownHunkPrefix(content: string): string | null {
  if (!content.includes("```") && !content.includes("~~~")) return null;
  const lines = content.split(/\r?\n/);
  const fences: MarkdownFence[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const fence = parseMarkdownFence(lines[lineIndex]!, lineIndex);
    if (fence) fences.push(fence);
  }
  const first = fences[0];
  if (!first || !first.isBare) return null;

  const outside = simulateMarkdownFences(fences, null);
  const inside = simulateMarkdownFences(fences, { char: first.char, length: first.length });
  const prefix = `${first.char.repeat(first.length)}\n`;

  if (inside.swallowedInfoFences < outside.swallowedInfoFences) return prefix;
  if (inside.swallowedInfoFences > outside.swallowedInfoFences) return null;
  if (!inside.unclosedAtEnd && outside.unclosedAtEnd) {
    const prevLine = first.lineIndex > 0 ? lines[first.lineIndex - 1]!.trim() : null;
    const nextLine = first.lineIndex + 1 < lines.length ? lines[first.lineIndex + 1]!.trim() : null;
    const looksLikeBareOpener =
      (prevLine === null || prevLine === "" || prevLine.endsWith(":")) &&
      nextLine !== null &&
      nextLine !== "" &&
      !MARKDOWN_SUBHEADING_REGEX.test(nextLine);
    if (looksLikeBareOpener) return null;
    return prefix;
  }
  return null;
}

function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && line.charCodeAt(cursor) === 92; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findLastUnescapedChar(line: string, targetCode: number): number {
  for (let index = line.length - 1; index >= 0; index -= 1) {
    if (line.charCodeAt(index) === targetCode && !isEscaped(line, index)) return index;
  }
  return -1;
}

function scoreTripleQuoteOpen(
  line: string,
  col: number,
  prevNonEmptyTail: string | null,
  hashComment: boolean,
  stringPrefixRegex: RegExp | null,
): number {
  let beforeEnd = col - 1;
  while (beforeEnd >= 0 && isWhitespaceCode(line.charCodeAt(beforeEnd))) beforeEnd -= 1;
  const beforeEmpty = beforeEnd < 0;
  const beforeTail = beforeEmpty ? "" : line.slice(Math.max(0, beforeEnd - 31), beforeEnd + 1);
  const beforeRawTail = line.slice(Math.max(0, col - 32), col);

  let afterStart = col + 3;
  while (afterStart < line.length && isWhitespaceCode(line.charCodeAt(afterStart))) {
    afterStart += 1;
  }
  const afterEmpty = afterStart >= line.length;
  const afterHead = afterEmpty ? "" : line.slice(afterStart, afterStart + 16);

  const hasTrailingComment =
    afterStart > col + 3 && (hashComment ? afterHead.startsWith("#") : afterHead.startsWith("//"));
  if (STRONG_CLOSE_AFTER_TRIPLE_REGEX.test(afterHead) || hasTrailingComment) return -2;

  const isStrongOpen =
    (stringPrefixRegex !== null && stringPrefixRegex.test(beforeRawTail)) ||
    STRONG_OPEN_BEFORE_TRIPLE_REGEX.test(beforeTail) ||
    (beforeTail.endsWith(":") && beforeEnd < col - 1);
  if (isStrongOpen) return 2;
  if (beforeEmpty && !afterEmpty) return 1;
  if (beforeEmpty && afterEmpty) {
    return prevNonEmptyTail !== null && PREV_LINE_OPENER_REGEX.test(prevNonEmptyTail) ? 1 : -1;
  }
  if (!beforeEmpty && afterEmpty) return -1;
  return 0;
}

function evaluateTripleQuoteDelimiter(
  lines: ReadonlyArray<string>,
  delim: "'''" | '"""',
  hashComment: boolean,
  stringPrefixRegex: RegExp | null,
): { readonly margin: number; readonly lineIndex: number; readonly col: number } | null {
  const otherQuoteCode = delim === "'''" ? 34 : 39;
  let occurrenceCount = 0;
  let outsideEvidence = 0;
  let firstLineIndex = -1;
  let firstCol = -1;
  let prevNonEmptyTail: string | null = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (line.includes(delim)) {
      const lastOtherQuote = findLastUnescapedChar(line, otherQuoteCode);
      let otherQuoteCount = 0;
      let commentStarted = false;
      let scanPos = 0;
      let searchFrom = 0;

      while (searchFrom < line.length) {
        const col = line.indexOf(delim, searchFrom);
        if (col === -1) break;

        while (scanPos < col) {
          const code = line.charCodeAt(scanPos);
          if (code === otherQuoteCode && !isEscaped(line, scanPos)) {
            otherQuoteCount += 1;
          } else if (!commentStarted && otherQuoteCount % 2 === 0) {
            const atBoundary = scanPos === 0 || isWhitespaceCode(line.charCodeAt(scanPos - 1));
            if (
              atBoundary &&
              (hashComment
                ? code === 35
                : code === 47 && scanPos + 1 < line.length && line.charCodeAt(scanPos + 1) === 47)
            ) {
              commentStarted = true;
            }
          }
          scanPos += 1;
        }

        if (isEscaped(line, col)) {
          searchFrom = col + 1;
          continue;
        }
        searchFrom = col + 3;

        if (otherQuoteCount % 2 === 1 && col + 3 <= lastOtherQuote) continue;
        if (commentStarted) {
          let afterStart = col + 3;
          while (afterStart < line.length && isWhitespaceCode(line.charCodeAt(afterStart))) {
            afterStart += 1;
          }
          if (
            afterStart >= line.length ||
            !CLOSING_PUNCT_AFTER_REGEX.test(line.slice(afterStart, afterStart + 1))
          ) {
            continue;
          }
        }

        const score = scoreTripleQuoteOpen(
          line,
          col,
          prevNonEmptyTail,
          hashComment,
          stringPrefixRegex,
        );
        outsideEvidence += occurrenceCount % 2 === 0 ? score : -score;
        if (occurrenceCount === 0) {
          firstLineIndex = lineIndex;
          firstCol = col;
        }
        occurrenceCount += 1;
      }
    }

    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.length > 0) {
      prevNonEmptyTail = trimmedEnd.slice(-32);
    }
  }

  if (occurrenceCount === 0) return null;
  const insideEvidence = -outsideEvidence;
  const outsideScore = outsideEvidence + (occurrenceCount % 2 === 0 ? 1 : -1);
  const insideScore = insideEvidence + (occurrenceCount % 2 === 1 ? 1 : -1);
  const margin = insideScore - outsideScore;
  if (margin <= 0 || insideEvidence <= 0) return null;
  return { margin, lineIndex: firstLineIndex, col: firstCol };
}

function getTripleQuoteHunkPrefix(content: string, lang: string): string | null {
  const delims: ReadonlyArray<"'''" | '"""'> = TRIPLE_SINGLE_AND_DOUBLE_LANGUAGES.has(lang)
    ? ["'''", '"""']
    : TRIPLE_DOUBLE_ONLY_LANGUAGES.has(lang)
      ? ['"""']
      : [];
  if (delims.length === 0) return null;
  const activeDelims = delims.filter((delim) => content.includes(delim));
  if (activeDelims.length === 0) return null;

  const lines = content.split(/\r?\n/);
  const hashComment = HASH_COMMENT_LANGUAGES.has(lang);
  const stringPrefixRegex = PYTHON_STRING_PREFIX_LANGUAGES.has(lang)
    ? PYTHON_STRING_PREFIX_REGEX
    : RAW_R_STRING_PREFIX_LANGUAGES.has(lang)
      ? RAW_R_STRING_PREFIX_REGEX
      : null;
  let best:
    | {
        readonly delim: "'''" | '"""';
        readonly margin: number;
        readonly lineIndex: number;
        readonly col: number;
      }
    | undefined;

  for (const delim of activeDelims) {
    const candidate = evaluateTripleQuoteDelimiter(lines, delim, hashComment, stringPrefixRegex);
    if (!candidate) continue;
    if (
      !best ||
      candidate.margin > best.margin ||
      (candidate.margin === best.margin &&
        (candidate.lineIndex < best.lineIndex ||
          (candidate.lineIndex === best.lineIndex && candidate.col < best.col)))
    ) {
      best = { delim, ...candidate };
    }
  }

  if (!best) return null;
  return lang === "toml" ? `a = ${best.delim}\n` : `${best.delim}\n`;
}

/**
 * Returns a single synthetic opening line (ending in "\n") when a mid-file diff hunk starts
 * inside an already-open fenced code block or triple-quoted string, so tokenizing `prefix + content`
 * and dropping the first token line restores the real delimiter parity for the hunk.
 */
export function getPartialHunkHighlightPrefix(content: string, language: string): string | null {
  if (content.length === 0) return null;
  const lang = language.toLowerCase();
  if (MARKDOWN_LANGUAGES.has(lang)) return getMarkdownHunkPrefix(content);
  return getTripleQuoteHunkPrefix(content, lang);
}
