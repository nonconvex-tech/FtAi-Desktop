import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { mockProtocolHandlers, mockSetAsDefault, mockRegisterPrivileged } = vi.hoisted(() => {
  const handlers = new Map<string, (request: Request) => unknown>();
  return {
    mockProtocolHandlers: handlers,
    mockSetAsDefault: vi.fn(),
    mockRegisterPrivileged: vi.fn(),
  };
});

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    setAsDefaultProtocolClient: mockSetAsDefault,
  },
  protocol: {
    registerSchemesAsPrivileged: mockRegisterPrivileged,
    handle: vi.fn((scheme: string, handler: (request: Request) => unknown) => {
      mockProtocolHandlers.set(scheme, handler);
    }),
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

import { ProtocolManager, registerPrivilegedSchemes } from "../apps/electron/main/protocol";

describe("本地媒体流式协议 ftai://local-file（Range/206 + MIME 白名单 + 来源门禁）", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ftai-local-media-")));
    mockProtocolHandlers.clear();
    mockSetAsDefault.mockClear();
    mockRegisterPrivileged.mockClear();
    new ProtocolManager(() => null).register();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function handlerFor(scheme: string) {
    const handler = mockProtocolHandlers.get(scheme);
    expect(handler).toBeDefined();
    return handler!;
  }

  function request(url: string, method = "GET", headers?: Record<string, string>): Request {
    return {
      url,
      method,
      headers: new Headers(headers),
    } as unknown as Request;
  }

  it("将 ftai 注册为支持 stream/secure/standard 的特权 scheme", () => {
    registerPrivilegedSchemes();
    expect(mockRegisterPrivileged).toHaveBeenCalledTimes(1);
    const schemes = mockRegisterPrivileged.mock.calls[0][0] as Array<{
      scheme: string;
      privileges: Record<string, boolean>;
    }>;
    const ftai = schemes.find((entry) => entry.scheme === "ftai");
    expect(ftai?.privileges).toMatchObject({
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    });
  });

  it("完整流式读取 mp4 并支持 HTTP Range 206 分片、后缀范围、HEAD 与 416", async () => {
    const mp4Path = path.join(tempDir, "demo clip.mp4");
    const payload = Buffer.from("0123456789ABCDEF");
    fs.writeFileSync(mp4Path, payload);

    const handler = handlerFor("ftai");
    const baseUrl = `ftai://local-file/${encodeURIComponent(mp4Path)}?v=2`;

    // 200 完整读取
    const full = (await handler(
      request(baseUrl, "GET", { referer: "ftai-app://app/" }),
    )) as Response;
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("video/mp4");
    expect(full.headers.get("Accept-Ranges")).toBe("bytes");
    expect(full.headers.get("Content-Length")).toBe("16");
    expect(full.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await full.text()).toBe("0123456789ABCDEF");

    // 206 指定字节区间
    const slice = (await handler(
      request(baseUrl, "GET", { range: "bytes=2-5", origin: "ftai-app://app" }),
    )) as Response;
    expect(slice.status).toBe(206);
    expect(slice.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(slice.headers.get("Content-Length")).toBe("4");
    expect(await slice.text()).toBe("2345");

    // 206 开放尾部范围 bytes=10-
    const tail = (await handler(
      request(baseUrl, "GET", { range: "bytes=10-" }),
    )) as Response;
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe("bytes 10-15/16");
    expect(await tail.text()).toBe("ABCDEF");

    // 206 后缀范围 bytes=-4
    const suffix = (await handler(
      request(baseUrl, "GET", { range: "bytes=-4" }),
    )) as Response;
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe("bytes 12-15/16");
    expect(await suffix.text()).toBe("CDEF");

    // HEAD 不返回主体但保留元信息头
    const head = (await handler(request(baseUrl, "HEAD"))) as Response;
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("16");
    expect(await head.text()).toBe("");

    // 416 越界范围
    const invalid = (await handler(
      request(baseUrl, "GET", { range: "bytes=999-1000" }),
    )) as Response;
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe("bytes */16");
  });

  it("为 SVG 附带沙箱 CSP，并拒绝非媒体文件、目录穿越、外部来源与非 GET/HEAD 方法", async () => {
    const svgPath = path.join(tempDir, "icon.svg");
    const secretPath = path.join(tempDir, "secret.env");
    fs.writeFileSync(svgPath, "<svg></svg>");
    fs.writeFileSync(secretPath, "TOKEN=123");

    const handler = handlerFor("ftai");

    const svgRes = (await handler(
      request(`ftai://local-file/${encodeURIComponent(svgPath)}`),
    )) as Response;
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

    // MIME 白名单：绝不放行 .env / 任意非媒体文件
    const secretRes = (await handler(
      request(`ftai://local-file/${encodeURIComponent(secretPath)}`),
    )) as Response;
    expect(secretRes.status).toBe(404);

    // 拒绝非应用来源
    const foreignRes = (await handler(
      request(`ftai://local-file/${encodeURIComponent(svgPath)}`, "GET", {
        origin: "https://evil.example",
      }),
    )) as Response;
    expect(foreignRes.status).toBe(403);

    // 拒绝 .. 穿越
    const traversalRes = (await handler(
      request(`ftai://local-file/${encodeURIComponent(`${tempDir}/../icon.svg`)}`),
    )) as Response;
    expect(traversalRes.status).toBe(400);

    // 拒绝非 GET/HEAD
    const postRes = (await handler(
      request(`ftai://local-file/${encodeURIComponent(svgPath)}`, "POST"),
    )) as Response;
    expect(postRes.status).toBe(405);
  });

  it("拒绝非 local-file 主机名的协议请求（deep link 等），不触碰文件系统", async () => {
    const handler = handlerFor("ftai");
    const response = (await handler(
      request("ftai://skills/install?name=demo"),
    )) as Response;

    expect(response.status).toBe(404);
  });

  it("拒绝相对路径与非法百分号编码", async () => {
    const handler = handlerFor("ftai");
    expect(((await handler(request("ftai://local-file/foo.png"))) as Response).status).toBe(400);
    expect(((await handler(request("ftai://local-file/%E0%A4%A"))) as Response).status).toBe(400);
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

    expect(((await handler(request("ftai-mcp-app://shared-origin/vendor/katex.min.js"))) as Response).status).toBe(404);
    expect(((await handler(request(`ftai-mcp-app://${host}/vendor/katex.min.js?inject=1`))) as Response).status).toBe(404);
    expect(((await handler(request(`ftai-mcp-app://${host}/vendor/secret.js`))) as Response).status).toBe(404);
  });
});
