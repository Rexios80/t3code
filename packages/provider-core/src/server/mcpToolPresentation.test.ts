import { describe, expect, it } from "@effect/vitest";
import {
  formatMcpToolApprovalDetail,
  formatMcpToolInputPreview,
  mcpToolPresentation,
} from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each(["javascript:alert(1)"])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });

  it("formats MCP tool inputs with readable code, secret redaction, and bounded previews", () => {
    const script =
      'async () => {\n  return await cloudflare.request({ method: "GET", path: "/zones" });\n}';
    expect(formatMcpToolApprovalDetail("cloudflare.execute", { code: script })).toBe(
      `cloudflare.execute\n${script}`,
    );

    expect(
      formatMcpToolInputPreview({
        url: "https://api.example.com/zones",
        method: "GET",
        key: "zone-cache-key",
        pageToken: "cursor-2",
        maxTokens: 500,
        secretName: "CLOUDFLARE_TOKEN",
        apiKey: "sk-live-secret",
        headers: {
          Authorization: "Bearer super-secret",
          "X-Api-Key": "secret-header",
          Accept: "application/json",
        },
      }),
    ).toBe(
      '{"url":"https://api.example.com/zones","method":"GET","key":"zone-cache-key","pageToken":"cursor-2","maxTokens":500,"secretName":"CLOUDFLARE_TOKEN","apiKey":"[REDACTED]","headers":{"Authorization":"[REDACTED]","X-Api-Key":"[REDACTED]","Accept":"application/json"}}',
    );

    expect(formatMcpToolApprovalDetail("cloudflare.whoami", {})).toBe("cloudflare.whoami");

    const bounded = formatMcpToolInputPreview(
      { code: `${"a".repeat(300)}\n${"z".repeat(300)}` },
      {
        maxChars: 120,
      },
    );
    expect(bounded).toBeDefined();
    expect(bounded!.length).toBeLessThanOrEqual(120);
    expect(bounded).toContain("[truncated]");
    expect(bounded!.startsWith("aaa")).toBe(true);
    expect(bounded!.endsWith("zzz")).toBe(true);
  });
});
