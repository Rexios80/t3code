import type { ToolActivityIcon, ToolActivitySource } from "@t3tools/contracts/providerRuntime";
import {
  isT3McpServerName,
  resolveT3McpToolDefinition,
} from "@t3tools/shared/t3McpToolPresentation";

export function normalizeMcpText(value: unknown, maxLength = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/\s+/gu, " ");
  return text.length > 0 && text.length <= maxLength ? text : undefined;
}

export function normalizeMcpHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.href.length <= 4096
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function mcpToolPresentation(input: {
  readonly toolName?: unknown;
  readonly serverName?: unknown;
  readonly title?: unknown;
  readonly serverDisplayName?: unknown;
  readonly iconUrl?: unknown;
  readonly iconUrlDark?: unknown;
  readonly source?: unknown;
}): {
  readonly title?: string;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
} {
  const source =
    typeof input.source === "object" && input.source !== null ? input.source : undefined;
  const qualified =
    typeof input.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(input.toolName) : null;
  const server = normalizeMcpText(input.serverName ?? qualified?.[1] ?? input.serverDisplayName);
  const tool = normalizeMcpText(qualified?.[2] ?? input.toolName);
  if (server && tool && resolveT3McpToolDefinition(`${server}.${tool}`)) return {};
  const title =
    normalizeMcpText(input.title) ??
    (server && tool ? normalizeMcpText(tool.replace(/[_-]+/gu, " ")) : undefined);
  // T3's own tools are never a third-party integration, even ones the summary registry lacks.
  if (!server || isT3McpServerName(server)) return title ? { title } : {};
  const name =
    normalizeMcpText(input.serverDisplayName) ??
    normalizeMcpText(source && Reflect.get(source, "name")) ??
    normalizeMcpText(server.replace(/[_-]+/gu, " ")) ??
    server;
  const logoUrl =
    normalizeMcpHttpUrl(input.iconUrl) ??
    normalizeMcpHttpUrl(source && Reflect.get(source, "logoUrl"));
  const logoUrlDark =
    normalizeMcpHttpUrl(input.iconUrlDark) ??
    normalizeMcpHttpUrl(source && Reflect.get(source, "logoUrlDark"));
  const icon = logoUrl
    ? { _tag: "themed-logo" as const, logoUrl, ...(logoUrlDark ? { logoUrlDark } : {}) }
    : undefined;
  return {
    ...(title ? { title } : {}),
    ...(icon ? { toolIcon: icon } : {}),
    toolSource: {
      key: `mcp:${server.toLowerCase()}`,
      name,
      kind: "integration",
      ...(icon ? { icon } : {}),
    },
  };
}

const DEFAULT_MCP_INPUT_PREVIEW_MAX_CHARS = 4_000;
const MAX_MCP_INPUT_SANITIZE_DEPTH = 6;
const MAX_MCP_INPUT_SANITIZE_NODES = 256;
const PRIMARY_MCP_CODE_KEYS = ["code", "script", "sql"] as const;

const NON_SECRET_TOKEN_KEY =
  /(?:^|[_-])(?:page|next|prev|cursor|continuation|sync|resume|max|min|total|input|output|prompt|completion|cached)[_-]?tokens?$/i;
const SECRET_INPUT_KEY =
  /(?:^|[_-])(?:password|passwd|pwd|passphrase|authorization|cookie|credentials?)(?:$|[_-])|(?:^|[_-])(?:secret(?:[_-]?(?:key|token))?|(?:api|access|refresh|auth|bearer|id|session|csrf|oauth|client|private|signing|encryption|master)[_-]?(?:key|token)|token|connection[_-]?string)(?:$|[_-](?:value|data|text|body|string|pem|b64|base64|hex|hash|secret)$)/i;

const INLINE_PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----|$)/g;
const INLINE_URL_CREDENTIALS =
  /\b(https?|wss?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps):\/\/([^:@/\s?#"'`<>\\,{}[\]()]*):([^@/\s?#"'`<>\\]+)@/gi;
const INLINE_AUTH_HEADER =
  /\b(Authorization[ \t]*:[ \t]*(?:Bearer|Basic|Token)[ \t]+)[A-Za-z0-9._~+/:=-]+/gi;
const INLINE_BEARER_TOKEN = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{16,}/gi;
const INLINE_TOKEN_PREFIX =
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16}(?![0-9A-Za-z]))/g;

function isSecretInputKey(key: string): boolean {
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase();
  if (NON_SECRET_TOKEN_KEY.test(normalized)) return false;
  return SECRET_INPUT_KEY.test(normalized);
}

function redactInlineMcpSecrets(value: string): string {
  return value
    .replace(INLINE_PEM_PRIVATE_KEY, "[REDACTED]")
    .replace(INLINE_URL_CREDENTIALS, "$1://$2:[REDACTED]@")
    .replace(INLINE_AUTH_HEADER, "$1[REDACTED]")
    .replace(INLINE_BEARER_TOKEN, "$1[REDACTED]")
    .replace(INLINE_TOKEN_PREFIX, "[REDACTED]");
}

function safeSlicePrefix(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const last = value.charCodeAt(maxChars - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
}

function safeSliceSuffix(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const start = value.length - maxChars;
  const prev = value.charCodeAt(start - 1);
  const first = value.charCodeAt(start);
  const adjustedStart =
    prev >= 0xd800 && prev <= 0xdbff && first >= 0xdc00 && first <= 0xdfff ? start + 1 : start;
  return value.slice(adjustedStart);
}

function truncateMcpPreview(
  value: string,
  maxChars: number,
  state?: { truncated: boolean },
): string {
  if (value.length <= maxChars) return value;
  if (state) state.truncated = true;
  if (maxChars < 80) {
    return `${safeSlicePrefix(value, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  const marker = value.includes("\n") ? "\n... [truncated] ...\n" : " ... [truncated] ... ";
  const available = Math.max(0, maxChars - marker.length);
  const headChars = Math.floor(available * 0.7);
  const tailChars = available - headChars;
  return `${safeSlicePrefix(value, headChars)}${marker}${safeSliceSuffix(value, tailChars)}`;
}

function sanitizeMcpInputValue(
  value: unknown,
  budget: { nodes: number; maxLeafChars: number; truncated: boolean },
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (budget.nodes <= 0) {
    budget.truncated = true;
    return "[truncated]";
  }
  budget.nodes -= 1;
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    const redacted = redactInlineMcpSecrets(value);
    return redacted.length > budget.maxLeafChars
      ? truncateMcpPreview(redacted, budget.maxLeafChars, budget)
      : redacted;
  }
  if (depth >= MAX_MCP_INPUT_SANITIZE_DEPTH) {
    budget.truncated = true;
    return "[truncated]";
  }
  if (typeof value !== "object") {
    const redacted = redactInlineMcpSecrets(String(value));
    return redacted.length > budget.maxLeafChars
      ? truncateMcpPreview(redacted, budget.maxLeafChars, budget)
      : redacted;
  }
  if (seen.has(value)) {
    budget.truncated = true;
    return "[circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const items: Array<unknown> = [];
    for (const entry of value) {
      if (budget.nodes <= 0) {
        budget.truncated = true;
        items.push("[truncated]");
        break;
      }
      items.push(sanitizeMcpInputValue(entry, budget, depth + 1, seen));
    }
    return items;
  }

  const sanitized: Record<string, unknown> = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (budget.nodes <= 0) {
      budget.truncated = true;
      sanitized._truncated = true;
      break;
    }
    const entry = Reflect.get(value, key);
    if (entry === undefined) {
      budget.nodes -= 1;
      continue;
    }
    if (isSecretInputKey(key)) {
      sanitized[key] = entry === null || entry === "" ? entry : "[REDACTED]";
      budget.nodes -= 1;
      continue;
    }
    sanitized[key] = sanitizeMcpInputValue(entry, budget, depth + 1, seen);
  }
  return sanitized;
}

export function inspectMcpToolInputPreview(
  input: unknown,
  options?: { readonly maxChars?: number },
): { readonly preview: string | undefined; readonly truncated: boolean } {
  if (input === undefined || input === null) return { preview: undefined, truncated: false };
  const maxChars = options?.maxChars ?? DEFAULT_MCP_INPUT_PREVIEW_MAX_CHARS;
  const budget = {
    nodes: MAX_MCP_INPUT_SANITIZE_NODES,
    maxLeafChars: Math.max(maxChars * 2, 1_000),
    truncated: false,
  };
  const sanitized = sanitizeMcpInputValue(input, budget, 0, new WeakSet());

  if (typeof sanitized === "string") {
    const trimmed = sanitized.trim();
    return {
      preview: trimmed.length > 0 ? truncateMcpPreview(trimmed, maxChars, budget) : undefined,
      truncated: budget.truncated,
    };
  }

  if (typeof sanitized === "object" && sanitized !== null && !Array.isArray(sanitized)) {
    const record = sanitized as Record<string, unknown>;
    const entries = Object.entries(record);
    if (entries.length === 0) return { preview: undefined, truncated: budget.truncated };
    for (const codeKey of PRIMARY_MCP_CODE_KEYS) {
      const codeValue = record[codeKey];
      if (typeof codeValue !== "string" || codeValue.trim().length === 0) continue;
      const codeText = codeValue.trim();
      const restEntries = entries.filter(([key]) => key !== codeKey);
      if (restEntries.length === 0) {
        return {
          preview: truncateMcpPreview(codeText, maxChars, budget),
          truncated: budget.truncated,
        };
      }
      const restJson = JSON.stringify(Object.fromEntries(restEntries));
      return {
        preview: truncateMcpPreview(`${restJson}\n${codeText}`, maxChars, budget),
        truncated: budget.truncated,
      };
    }
  }

  const serialized = JSON.stringify(sanitized);
  if (!serialized || serialized === "{}" || serialized === "[]") {
    return { preview: undefined, truncated: budget.truncated };
  }
  return {
    preview: truncateMcpPreview(serialized, maxChars, budget),
    truncated: budget.truncated,
  };
}

export function formatMcpToolInputPreview(
  input: unknown,
  options?: { readonly maxChars?: number },
): string | undefined {
  return inspectMcpToolInputPreview(input, options).preview;
}

export function formatMcpToolApprovalDetail(
  toolLabel: string,
  input: unknown,
  options?: { readonly maxChars?: number },
): string {
  const label = toolLabel.trim();
  const preview = formatMcpToolInputPreview(input, options);
  if (!preview) return label;
  return label ? `${label}\n${preview}` : preview;
}

const STREAMED_TOOL_FIELD_PATTERN =
  /(?:[{,]\s*)"(file_path|notebook_path|path|filename|fileName|command|cmd|script|pattern|glob|query|url)"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
export const STREAMED_TOOL_JSON_SCAN_LIMIT = 2048;

function isTopLevelJsonOffset(source: string, offset: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i <= offset; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return !inString && depth === 1;
}

export function extractStreamedToolField(partialJson: string): Record<string, string> | null {
  for (const match of partialJson.matchAll(STREAMED_TOOL_FIELD_PATTERN)) {
    if (!isTopLevelJsonOffset(partialJson, match.index)) continue;
    try {
      const value = JSON.parse(`"${match[2]}"`);
      if (typeof value === "string" && value.trim().length > 0) return { [match[1]!]: value };
    } catch {
      // Incomplete escape; wait for the full tool frame.
    }
  }
  return null;
}
