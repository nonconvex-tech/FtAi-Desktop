import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockProtocolHandlers, mockSetAsDefault, mockNetFetch } = vi.hoisted(() => {
  const handlers = new Map<string, (request: Request) => unknown>();
  return {
    mockProtocolHandlers: handlers,
    mockSetAsDefault: vi.fn(),
    mockNetFetch: vi.fn(),
  };
});

vi.mock("electron", () => ({
  app: {
    setAsDefaultProtocolClient: mockSetAsDefault,
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn((scheme: string, handler: (request: Request) => unknown) => {
      mockProtocolHandlers.set(scheme, handler);
    }),
  },
  net: {
    fetch: mockNetFetch,
  },
  session: {
    defaultSession: {
      webRequest: {
        onBeforeSendHeaders: vi.fn(),
        onCompleted: vi.fn(),
      },
    },
  },
}));

import { ProtocolManager } from "../apps/electron/main/protocol";

describe("本地文件协议 ftai://local-file（对齐 Tauri convertFileSrc 图片预览）", () => {
  beforeEach(() => {
    mockProtocolHandlers.clear();
    mockSetAsDefault.mockClear();
    mockNetFetch.mockReset();
    mockNetFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    new ProtocolManager(() => null).register();
  });

  function handlerFor(scheme: string) {
    const handler = mockProtocolHandlers.get(scheme);
    expect(handler).toBeDefined();
    return handler!;
  }

  function request(url: string, method = "GET"): Request {
    return { url, method } as Request;
  }

  it("将 ftai://local-file/<绝对路径> 转换为 file:// URL 交给网络层读取", async () => {
    const handler = handlerFor("ftai");
    const response = await handler(
      request(`ftai://local-file/${encodeURIComponent("/tmp/photo card.png")}`),
    );

    expect(mockNetFetch).toHaveBeenCalledTimes(1);
    expect(mockNetFetch.mock.calls[0][0]).toBe("file:///tmp/photo%20card.png");
    expect(response).toBeInstanceOf(Response);
  });

  it("拒绝非 local-file 主机名的协议请求（deep link 等），不触碰文件系统", async () => {
    const handler = handlerFor("ftai");
    const response = (await handler(
      request("ftai://skills/install?name=demo"),
    )) as Response;

    expect(mockNetFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(404);
  });

  it("拒绝相对路径，避免目录穿越", async () => {
    const handler = handlerFor("ftai");
    const response = (await handler(request("ftai://local-file/foo.png"))) as Response;

    expect(mockNetFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
  });

  it("对非法百分号编码返回 400", async () => {
    const handler = handlerFor("ftai");
    const response = (await handler(
      request("ftai://local-file/%E0%A4%A"),
    )) as Response;

    expect(mockNetFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
  });

  it("在合法 UUID 实例域名下按同源白名单返回 ftai-mcp-app 离线静态库并带安全响应头", async () => {
    const handler = handlerFor("ftai-mcp-app");
    const host = "2f4bc968-1a1a-4a4c-8dd4-15adf765510d";

    const jsRes = (await handler(
      request(`ftai-mcp-app://${host}/vendor/katex.min.js`),
    )) as Response;
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(jsRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect((await jsRes.text()).length).toBeGreaterThan(1000);

    const fontRes = (await handler(
      request(`ftai-mcp-app://${host}/vendor/fonts/KaTeX_Main-Regular.woff2`),
    )) as Response;
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("Content-Type")).toBe("font/woff2");
    expect((await fontRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    const badHost = (await handler(
      request("ftai-mcp-app://shared-origin/vendor/katex.min.js"),
    )) as Response;
    expect(badHost.status).toBe(404);

    const withQuery = (await handler(
      request(`ftai-mcp-app://${host}/vendor/katex.min.js?inject=1`),
    )) as Response;
    expect(withQuery.status).toBe(404);

    const unknownFile = (await handler(
      request(`ftai-mcp-app://${host}/vendor/secret.js`),
    )) as Response;
    expect(unknownFile.status).toBe(404);
  });
});
