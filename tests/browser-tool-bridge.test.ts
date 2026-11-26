// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";
import { CHROME_TAB, SHOP, bridge, callTool, cancelCall, resultJson, seedSession, sendToolCall, stubPreload } from "./helpers/browser-bridge-fixture";

/**
 * 界面一侧的浏览器调用执行：宿主经 serve 流推来调用，installBrowserToolBridge 建两个后端的上下文执行，
 * 把结构化结果交回。这里锁接线本身：宿主取消后不再交回、执行器出错按命令失败交回、权限请求带上这次调用与浏览器。
 */

vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);


beforeEach(() => {
  resetBrowserFixture();
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  bridge.complete.mockClear();
  bridge.requestPermission.mockClear();
  seedSession("s1", { title: "季度复盘" });
  sessionFixture.currentSessionId = "s1";
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("执行宿主推来的调用", () => {
  it("权限请求带上这次调用的编号与执行它的浏览器（内置 / Chrome）", async () => {
    stubPreload();
    connectBrowserFixture();
    const builtin = sendToolCall({ sessionId: "s1", tool: "browser_open", args: { url: `${SHOP}/cart` } });
    await builtin.response();
    expect(bridge.requestPermission).toHaveBeenCalledWith(builtin.callId, expect.objectContaining({ kind: "access", origin: SHOP, browser: "builtin" }));
    const chrome = sendToolCall({ sessionId: "s1", tool: "browser_open", args: { url: `${SHOP}/cart`, browser: "chrome" } });
    await chrome.response();
    expect(bridge.requestPermission).toHaveBeenCalledWith(chrome.callId, expect.objectContaining({ kind: "access", origin: SHOP, browser: "chrome" }));
  });

  it("宿主拒绝了权限：结果是 declined，页面不动", async () => {
    const { invoke } = stubPreload();
    connectBrowserFixture();
    bridge.requestPermission.mockResolvedValueOnce({ result: "declined", decision: "decline" });
    const response = await callTool({ sessionId: "s1", tool: "browser_open", args: { url: `${SHOP}/cart`, browser: "chrome" } });
    expect(resultJson(response)).toEqual({ status: "declined", decision: "decline" });
    expect(invoke.mock.calls.some(([channel]) => channel === "browser_external_open")).toBe(false);
  });

  it("宿主取消之后：结果不再交回（宿主那边已经按取消结束）", async () => {
    let release!: () => void;
    stubPreload({ browser_external_read: () => new Promise((resolve) => { release = () => resolve({ ok: true, data: { tabId: CHROME_TAB, url: `${SHOP}/cart`, title: "购物车", text: "正文", truncated: false } }); }) });
    connectBrowserFixture();
    const { callId } = sendToolCall({ sessionId: "s1", tool: "browser_read", args: { tabId: CHROME_TAB } });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    cancelCall(callId);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bridge.complete.mock.calls.some(([id]) => id === callId)).toBe(false);
  });

  it("执行器自己出错（程序错误）：按命令失败交回，不让宿主一直等", async () => {
    stubPreload();
    connectBrowserFixture();
    const { browserToolServiceDesktop: browserToolService } = await import("@/services/desktop/browser-tool");
    vi.spyOn(browserToolService, "run").mockRejectedValueOnce(new Error("broken store"));
    const response = await callTool({ sessionId: "s1", tool: "browser_tabs" });
    expect(resultJson(response)).toMatchObject({ status: "error", code: "browser_command_failed" });
  });
});
