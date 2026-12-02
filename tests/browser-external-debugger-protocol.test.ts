import { describe, expect, it } from "vitest";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import * as protocol from "@shared/browser/external/protocol";

/**
 * Chrome 调试通道的协议契约：分组列表的解析、命令白名单、错误码在双向 RPC 里保真。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;

const NEW_ERROR_CODES = ["debugger_cancelled", "debugger_attach_failed", "dialog_pending", "command_not_allowed", "command_timeout"];

describe("分组列表里的「是小窗」标记", () => {
  it("parseGroupListResult 保留 isPopupWindow；缺省或 false 都合法；不是布尔值就是坏数据", () => {
    const tab = { id: id(42), title: "t", url: "https://a.example/", handedOverOrigin: null };
    const parsed = protocol.parseGroupListResult({ tabs: [{ ...tab, isPopupWindow: true }, tab, { ...tab, isPopupWindow: false }] }, "inst-a").tabs as any[];
    expect(parsed[0].isPopupWindow).toBe(true);
    expect(parsed[1].isPopupWindow ?? false).toBe(false);
    expect(parsed[2].isPopupWindow ?? false).toBe(false);
    expect(() => protocol.parseGroupListResult({ tabs: [{ ...tab, isPopupWindow: "yes" }] }, "inst-a")).toThrow(expect.objectContaining({ code: "invalid_params" }));
  });
});

describe("命令白名单（两侧共用同一份）", () => {
  const core = [
    "Accessibility.getFullAXTree", "DOM.getBoxModel", "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
    "Page.captureScreenshot", "Page.getNavigationHistory", "Page.navigateToHistoryEntry", "Page.handleJavaScriptDialog",
    "Page.close",   // 模型关页走 Page.close
    // 内置下拉选择、遮挡检测、等文字用到的脚本类命令也放行（防的是误用网络/存储等类别）
    "Runtime.callFunctionOn", "Runtime.evaluate", "DOM.resolveNode",
    // Chrome 上传要用 DOM.setFileInputFiles
    "DOM.setFileInputFiles",
  ];
  const forbidden = ["Network.enable", "Network.getCookies", "Storage.getCookies", "DOMStorage.getDOMStorageItems", "Page.setDownloadBehavior", "Fetch.enable", "Browser.close", "Target.createTarget"];

  it("协议里导出白名单；核心命令在里面，不该有的不在", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    expect(Array.isArray(list)).toBe(true);
    for (const method of core) expect(list).toContain(method);
    for (const method of forbidden) expect(list).not.toContain(method);
    expect(new Set(list).size).toBe(list.length);
  });
});

describe("错误码在双向 RPC 里保真", () => {
  it.each(NEW_ERROR_CODES)("%s：带参数原样传回，不会被降级成 invalid_params", async code => {
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", {
      boom: () => { throw new protocol.ExternalBrowserError(code as protocol.ExternalBrowserErrorCode, { type: "confirm", message: "确定吗" }); },
    });
    await expect(app.request("boom")).rejects.toMatchObject({ code, params: expect.objectContaining({ type: "confirm", message: "确定吗" }) });
    app.close(); ext.close();
  });
});
