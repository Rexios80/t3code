import { describe, expect, it } from "vite-plus/test";

import { getPartialHunkHighlightPrefix } from "./partialHunkHighlightPrefix.ts";

describe("getPartialHunkHighlightPrefix", () => {
  it.each([
    [
      "markdown closing fence before a fenced language block",
      "markdown",
      "}\n```\n\n## Configuring type IDs\n\n```dart\n@GenerateAdapters()\n```\n\n## Ignoring fields",
      "```\n",
    ],
    [
      "markdown single closing fence followed by prose",
      "markdown",
      "}\n```\n\n## Ignoring fields\n\nDescription.",
      "```\n",
    ],
    [
      "markdown 4-tilde closing fence preserves marker and length",
      "mdx",
      "code\n~~~~\n\n## Next\n\n~~~ts\nconst x = 1;\n~~~",
      "~~~~\n",
    ],
    ["markdown complete bare fenced block", "markdown", "text\n\n```\ncode\n```\n\ntext", null],
    [
      "markdown bare opening fence after prose boundary",
      "markdown",
      "Output:\n\n```\nline 1\nline 2",
      null,
    ],
    [
      "markdown 3 bare fences starting with a bare opener",
      "markdown",
      "Output:\n\n```\nline 1\n```\n\nMore:\n\n```\nline 2",
      null,
    ],
    [
      "markdown bare opening fence on first line followed by code",
      "markdown",
      "```\nline 1\nline 2",
      null,
    ],
    ["markdown inline triple backticks", "markdown", "```foo```\n\n## Heading", null],
    ["dart closing triple single quote", "dart", "  hello\n''';\n\nvoid main() {}", "'''\n"],
    [
      "dart closing triple quote preceded by b or colon before semicolon",
      "dart",
      "  option b''';\nvoid main() {}",
      "'''\n",
    ],
    [
      "dart closing triple quote followed by another opening triple quote",
      "dart",
      "  line 4\n''';\n\nconst b = '''\n  next",
      "'''\n",
    ],
    [
      "dart closing triple quote after unmatched double quote inside string",
      "dart",
      "  he said \"hello''';\nvoid main() {}",
      "'''\n",
    ],
    ["dart balanced triple-quoted string", "dart", "const a = '''\n  hello\n''';", null],
    ["dart raw string opening cut off at bottom", "dart", "final s = r'''\n  hello", null],
    [
      "dart ignores triple quotes in comments and double-quoted literals",
      "dart",
      "// handle ''' here\nfinal s = \"'''\";\nfinal x = 1; // note '''",
      null,
    ],
    [
      "python opening docstring starting with hash is not treated as a close",
      "python",
      'def foo(x):\n    """# Heading\n    Compute x.',
      null,
    ],
    [
      "python closing docstring cut off at top",
      "python",
      '    Compute x.\n    """\n    return x + 1',
      '"""\n',
    ],
    [
      "python hash inside double-quoted string does not hide opening triple quote",
      "python",
      "x = \"foo # bar\" + '''\n  body",
      null,
    ],
    [
      "kotlin closing triple quote with method call",
      "kotlin",
      '    |hello\n    """.trimIndent()\nfun main() {}',
      '"""\n',
    ],
    [
      "toml closing triple quote uses assignment opener",
      "toml",
      "line 4\n'''\nkey = 1",
      "a = '''\n",
    ],
  ])("%s", (_label, language, content, expected) => {
    expect(getPartialHunkHighlightPrefix(content, language)).toBe(expected);
  });
});
