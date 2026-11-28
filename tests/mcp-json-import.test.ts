import { describe, expect, it } from "vitest";
import {
  McpJsonImportError,
  formatMcpFormToJson,
  parseMcpJsonSnippet,
} from "@/components/app/settings/mcp-json-import";

describe("parseMcpJsonSnippet", () => {
  it("解析标准 mcpServers HTTP 配置，并兼容 headers 别名", () => {
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          context7: {
            url: "https://mcp.context7.com/mcp",
            bearer_token_env_var: "C7_TOKEN",
            headers: { "X-Api-Key": "secret-123" },
            env_http_headers: { Authorization: "AUTH_VAR" },
            tool_timeout_sec: 45,
          },
        },
      }),
    );
    expect(parsed).toMatchObject({
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
      bearer: "C7_TOKEN",
      headers: [{ key: "X-Api-Key", value: "secret-123" }],
      envHeaders: [{ key: "Authorization", value: "AUTH_VAR" }],
      extra: { tool_timeout_sec: 45 },
    });
  });

  it("解析标准 mcpServers stdio 配置，支持保留已存密钥", () => {
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            cwd: "/workspace",
            env: { TOKEN: null, NEW_KEY: "abc" },
            env_vars: ["HOME", { name: "PATH" }],
          },
        },
      }),
      { storedEnvKeys: new Set(["TOKEN"]) },
    );
    expect(parsed).toMatchObject({
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      cwd: "/workspace",
      env: [
        { key: "TOKEN", value: "", stored: "TOKEN" },
        { key: "NEW_KEY", value: "abc" },
      ],
      pass: ["HOME", "PATH"],
    });
  });

  it("支持裸配置对象与单服务器命名对象", () => {
    const bare = parseMcpJsonSnippet(JSON.stringify({ url: "https://a.test/mcp" }));
    expect(bare.name).toBeUndefined();
    expect(bare.transport).toBe("http");
    expect(bare.url).toBe("https://a.test/mcp");

    const named = parseMcpJsonSnippet(
      JSON.stringify({ docs: { command: "node", args: ["server.js"] } }),
    );
    expect(named.name).toBe("docs");
    expect(named.transport).toBe("stdio");
    expect(named.command).toBe("node");
  });

  it("校验非法 JSON、多服务器、缺少协议及混用协议", () => {
    expect(() => parseMcpJsonSnippet("{bad")).toThrowError(McpJsonImportError);
    try {
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: { a: { url: "https://a" }, b: { url: "https://b" } },
        }),
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(McpJsonImportError);
      expect((error as McpJsonImportError).code).toBe("multipleServers");
    }

    try {
      parseMcpJsonSnippet(JSON.stringify({ mcpServers: { a: { url: "https://a", command: "npx" } } }));
      expect.unreachable();
    } catch (error) {
      expect((error as McpJsonImportError).code).toBe("mixedTransport");
    }

    try {
      parseMcpJsonSnippet(JSON.stringify({ mcpServers: { a: {} } }));
      expect.unreachable();
    } catch (error) {
      expect((error as McpJsonImportError).code).toBe("missingTransport");
    }
  });

  it("表单转 JSON 时保留已存密钥为 null 不暴露明文", () => {
    const json = formatMcpFormToJson({
      name: "proof",
      transport: "http",
      command: "",
      args: [],
      cwd: "",
      env: [],
      pass: [],
      url: "https://example.com/mcp",
      bearer: "API_TOKEN",
      headers: [
        { key: "X-Secret", value: "", stored: "X-Secret" },
        { key: "X-Plain", value: "v1" },
      ],
      envHeaders: [],
    });
    const parsed = JSON.parse(json);
    expect(parsed).toEqual({
      mcpServers: {
        proof: {
          url: "https://example.com/mcp",
          bearer_token_env_var: "API_TOKEN",
          http_headers: { "X-Secret": null, "X-Plain": "v1" },
        },
      },
    });
  });
});
