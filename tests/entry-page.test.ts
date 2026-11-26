import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { renderEntryPage, SHELL_SCRIPT } from "../apps/electron/main/host/entry-page";
import { bootFailurePageUrl, failurePageUrl } from "../apps/electron/main/host/failure-page";
import {
  APP_ORIGIN,
  forwardWebRequest,
  isRustClientPath,
  isWebDocumentPath,
  rustPluginWebHost,
  rustWebHost,
  serveWebDocument,
} from "../apps/electron/main/host/web-app";

describe("网页应用入口页", () => {
  it("标题、图标与启动画面是我们自己的，脚本只有启动壳", () => {
    const page = renderEntryPage();
    expect(page).toContain(`<title>${APP_DISPLAY_NAME}</title>`);
    expect(page).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,');
    expect(page).toContain('<div id="root"><div id="ftai-splash">');
    expect(page.match(/<script\b/g)).toEqual(["<script"]);
    // 启动壳一执行就取 #root，必须等文档解析完
    expect(page).toContain(`<script defer src="${SHELL_SCRIPT}"></script>`);
    expect(page).not.toMatch(/deepseek|harness|manifest|favicon|stylesheet/i);
  });

  it("启动画面与故障页整页都能拖动窗口，故障页的文字与诊断退出拖窗才能选中和点开", () => {
    expect(renderEntryPage()).toContain("-webkit-app-region: drag");
    for (const url of [failurePageUrl("zh-CN", "摘要", "诊断", 3), bootFailurePageUrl("en-US", "诊断")]) {
      const page = decodeURIComponent(url);
      expect(page).toContain("min-height:100vh;-webkit-app-region:drag");
      expect(page).toContain("p,details{-webkit-app-region:no-drag}");
    }
  });

  it("主进程提供入口页与启动壳的脚本，其余转发给宿主", async () => {
    const dist = mkdtempSync(join(tmpdir(), "ftai-shell-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "assets", "shell.js"), "void 0");
    const page = await serveWebDocument(new Request("ftai-app://app/"), dist);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await page.text()).toBe(renderEntryPage());
    const script = await serveWebDocument(new Request(new URL(SHELL_SCRIPT, "ftai-app://app/")), dist);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    // 脚本名不带内容哈希，缓存了就拿不到重建或升级后的
    expect(script.headers.get("cache-control")).toBe("no-store");
    expect(await script.text()).toBe("void 0");
    expect(isWebDocumentPath("/assets/shell.js")).toBe(true);
    expect(isWebDocumentPath("/plugins/events")).toBe(false);
  });
});

/** 起一个记下请求头的假宿主，返回它的来源与收到的请求。 */
async function fakeHost(): Promise<{ origin: string; seen: { url: string; headers: IncomingHttpHeaders }[]; close(): void }> {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    response.writeHead(200, { "set-cookie": "session=secret", "cache-control": "max-age=31536000" });
    response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${String(port)}`, seen, close: () => server.close() };
}

describe("页面来源上的请求转发", () => {
  it("/client/ 下是 Rust 宿主组合的界面插件，其余不转发给它", () => {
    expect(isRustClientPath("/client/events")).toBe(true);
    expect(isRustClientPath("/client/@ftai/plugin-watchlist/client.js")).toBe(true);
    expect(isRustClientPath("/plugins/events")).toBe(false);
    expect(isRustClientPath("/clients")).toBe(false);
    expect(rustWebHost("ws://127.0.0.1:4100/ws?token=abc")).toEqual({
      origin: "http://127.0.0.1:4100",
      credentials: { authorization: "Bearer abc" },
    });
    expect(rustPluginWebHost("ws://127.0.0.1:4100/ws?token=abc")).toEqual({
      origin: "http://127.0.0.1:4100",
      credentials: { "x-ftai-app-token": "abc" },
    });
  });

  it("只带主进程替页面加的鉴权头，鉴权 Cookie 不回到页面，界面插件的产物不缓存", async () => {
    const host = await fakeHost();
    try {
      const request = new Request("ftai-app://app/client/@x/p/client.js?rev=1", {
        headers: { origin: APP_ORIGIN, cookie: "page=1", authorization: "Bearer from-page" },
      });
      const response = await forwardWebRequest(request, { origin: host.origin, credentials: { authorization: "Bearer token" } });
      expect(await response.text()).toBe("ok");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(host.seen[0]?.url).toBe("/client/@x/p/client.js?rev=1");
      expect(host.seen[0]?.headers.authorization).toBe("Bearer token");
      expect(host.seen[0]?.headers.cookie).toBeUndefined();

      const api = await forwardWebRequest(new Request("ftai-app://app/api/x"), { origin: host.origin, credentials: { cookie: "host=1" } });
      expect(api.headers.get("cache-control")).toBe("max-age=31536000");
      expect(host.seen[1]?.headers.cookie).toBe("host=1");
      expect(host.seen[1]?.headers.authorization).toBeUndefined();

      // 插件路由：页面自己的 Authorization 交给插件，页面伪造的令牌被主进程加的替换
      const plugin = new Request("ftai-app://app/dsh-x/api", { headers: { authorization: "Bearer from-page", "x-ftai-app-token": "forged" } });
      await forwardWebRequest(plugin, rustPluginWebHost(`ws://${new URL(host.origin).host}/ws?token=token`));
      expect(host.seen[2]?.headers.authorization).toBe("Bearer from-page");
      expect(host.seen[2]?.headers["x-ftai-app-token"]).toBe("token");

      // 来源不对的请求不转发
      const foreign = new Request("ftai-app://app/client/events", { headers: { origin: "https://example.com" } });
      expect((await forwardWebRequest(foreign, { origin: host.origin, credentials: {} })).status).toBe(403);
      expect(host.seen).toHaveLength(3);
    } finally {
      host.close();
    }
  });
});
