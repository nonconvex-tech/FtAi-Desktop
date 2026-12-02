import { describe, expect, it } from "vitest";
import {
  BUILTIN_TAB, CHROME_TAB, FORGED, INJECTION,
  allText, builtinContext, call, chromeContext, expectFailureShape, expectOnlyInsideBoundary, idleBuiltin, json, run,
} from "./helpers/browser-tool-fixtures";

/**
 * 工具层一侧的网页弹窗：Chrome 一侧模型能接受或关闭；扩展开关关闭时根本不声明 browser_dialog，硬调报 browser_unknown_tool；
 * 动作执行中弹出时结果带弹窗信息。
 */

// 开关关时 browser_dialog 从未声明，模型硬调与其他未声明工具同样处理
describe("扩展开关关闭时 browser_dialog 未声明：硬调报 browser_unknown_tool", () => {
  it.each([["内置标签页", BUILTIN_TAB], ["Chrome 标签页编号", CHROME_TAB]])("%s：报 browser_unknown_tool，不发命令、不审批", async (_label, tabId) => {
    const builtin = builtinContext();
    const payload = expectFailureShape(await run(call("browser_dialog", { tabId, action: "dismiss" }), { builtin, chrome: null }));
    expect(payload.code).toBe("browser_unknown_tool");
    expect(builtin.invoke).not.toHaveBeenCalled();
    expect(builtin.requestApproval).not.toHaveBeenCalled();
  });
});

// 没有 consequence 参数：内置一律不支持（先于其他检查）；Chrome 的 accept 按站点核对，dismiss 不核对
describe("browser_dialog 不带 consequence（内置先报不支持；Chrome accept 核对站点、dismiss 不核对）", () => {
  it("Chrome：dismiss 不带 consequence，照常关闭弹窗，不审批", async () => {
    const chrome = chromeContext({ dialog: { type: "confirm", message: "确定？" } });
    const response = await run(call("browser_dialog", { tabId: CHROME_TAB, action: "dismiss" }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success).toBe(true);
    expect(json(response)).toMatchObject({ status: "ok" });
    expect(chrome.performed()).toEqual([expect.objectContaining({ tabId: CHROME_TAB, kind: "dialog", dialogAction: "dismiss" })]);
    expect(chrome.context.requestApproval).not.toHaveBeenCalled();
  });

  // accept 按页面站点核对访问权限（与其他页面动作相同），除此之外不弹任何卡
  it("Chrome：accept（普通 confirm）不需要 consequence，按页面站点核对后处理弹窗，不弹审批卡", async () => {
    const chrome = chromeContext({ dialog: { type: "confirm", message: "确定？" } });
    const response = await run(call("browser_dialog", { tabId: CHROME_TAB, action: "accept" }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success).toBe(true);
    expect(chrome.context.requestPermission).toHaveBeenCalledWith(expect.objectContaining({ kind: "access" }));
    expect(chrome.context.requestApproval).not.toHaveBeenCalled();
    expect(chrome.performed()).toEqual([expect.objectContaining({ tabId: CHROME_TAB, kind: "dialog", dialogAction: "accept" })]);
  });
});

describe("动作执行中弹出弹窗：结果里带弹窗信息", () => {
  it("点击后弹出 confirm：status ok，带上弹窗类型与文字（文字在边界里）", async () => {
    const builtin = builtinContext({
      invoke: (async () => ({ ok: true, data: { dialog: { type: "confirm", message: FORGED } } })) as never,
    });
    const response = await run(call("browser_click", { tabId: BUILTIN_TAB, ref: "e1" }), { builtin, chrome: chromeContext().context });
    expect(response?.success).toBe(true);
    expect(json(response).status).toBe("ok");
    expect(allText(response)).toContain("confirm");
    expectOnlyInsideBoundary(response, INJECTION);
  });

  it("没有弹窗时结果里没有 dialog（回归）", async () => {
    const response = await run(call("browser_click", { tabId: BUILTIN_TAB, ref: "e1" }), { builtin: builtinContext(), chrome: chromeContext().context });
    expect(json(response)).not.toHaveProperty("dialog");
  });
});
