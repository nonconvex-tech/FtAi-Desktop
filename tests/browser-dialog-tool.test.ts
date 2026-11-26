import { describe, expect, it } from "vitest";
import {
  BUILTIN_TAB, BUILTIN_USER_TAB, CHROME_TAB, FORGED, INJECTION,
  allText, builtinContext, call, chromeContext, expectFailureShape, expectOnlyInsideBoundary, idleBuiltin, json, run,
} from "./helpers/browser-tool-fixtures";

/**
 * 工具层一侧：内置网页弹窗 alert / confirm / prompt。
 * 内置弹窗「只知道、不代点」：实机上模型代点后 FtAi 窗口上的原生框不会消失，
 * 所以内置上调用 browser_dialog 一律报 browser_action_unsupported（停下问用户），先于参数与 consequence 检查，
 * 不发出任何命令；弹窗挂着时其他动作报 browser_dialog_pending，提示请用户在 FtAi 窗口里点掉并要求停下来；
 * 动作执行中弹出时结果照旧带弹窗信息。Chrome 一侧：模型能接受或关闭。
 * 主进程一侧（监听、阻塞判断、轮末不替用户关、「离开此网站？」）见 browser-agent-controller-dialog-electron；
 * 内置契约表里没有 browser_dialog、也没有 dialog 通道，见 browser-agent-contract。
 * 按前缀认出是内置就立即报不支持，不查归属（不调 resolveTab）、不查参数，与 Chrome 上传同一顺序；
 * 扩展开关关闭时根本不声明 browser_dialog，硬调报 browser_unknown_tool，与其他未声明工具一样。
 */

const dialogCall = (args: Record<string, unknown>, tabId = BUILTIN_TAB) => call("browser_dialog", { tabId, ...args });

/** 内置上的 browser_dialog：报「这个浏览器不支持此操作」并要求停下来问用户，什么都不发、不审批。 */
async function expectUnsupportedOnBuiltin(args: Record<string, unknown>, tabId = BUILTIN_TAB) {
  const builtin = builtinContext();
  const chrome = chromeContext();
  const payload = expectFailureShape(await run(dialogCall(args, tabId), { builtin, chrome: chrome.context }));
  expect(payload.code).toBe("browser_action_unsupported");
  expect(typeof payload.nextStep, "应要求停下来问用户").toBe("string");
  expect(payload.nextStep).toMatch(/stop/i);
  // 按前缀认出是内置就立即报，不查归属
  expect(builtin.resolveTab, "不查归属").not.toHaveBeenCalled();
  expect(builtin.invoke, "不向主进程发任何命令").not.toHaveBeenCalled();
  expect(builtin.requestApproval).not.toHaveBeenCalled();
  expect(chrome.act).not.toHaveBeenCalled();
  expect(chrome.context.requestApproval).not.toHaveBeenCalled();
  return payload;
}

describe("browser_dialog 在内置标签页上：一律报 browser_action_unsupported", () => {
  it.each([
    ["接受", { action: "accept" }],
    ["接受（声明 mutating）", { action: "accept" }],
    ["关闭", { action: "dismiss" }],
    ["prompt 填字后接受", { action: "accept", text: "张三" }],
    ["action 不是 accept / dismiss（参数不对也先报不支持）", { action: "maybe" }],
    ["缺 action", {}],
    ["text 不是字符串", { action: "accept", text: 42 }],
  ])("%s：不发给主进程、不弹审批卡，报 browser_action_unsupported 并附 nextStep", async (_label, args) => {
    await expectUnsupportedOnBuiltin(args);
  });

  it("用户自己的标签页上也一样", async () => {
    await expectUnsupportedOnBuiltin({ action: "dismiss" }, BUILTIN_USER_TAB);
  });

  // 先认前缀，再谈归属与参数
  it("编号格式是内置的、但不属于本对话：同样报 browser_action_unsupported（不报找不到标签页），不查归属、不发命令", async () => {
    const payload = await expectUnsupportedOnBuiltin({ action: "accept" }, "browser:other");
    expect(payload.code).not.toBe("browser_tab_not_found");
  });

  it("编号属于本对话、但参数全错：同样报 browser_action_unsupported（不报参数不合法），不查归属、不发命令", async () => {
    const payload = await expectUnsupportedOnBuiltin({ action: 5, text: { bad: true } });
    expect(payload.code).not.toBe("browser_invalid_params");
  });
});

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
  it("内置：dismiss 不带 consequence，报 browser_action_unsupported，不发给主进程", async () => {
    await expectUnsupportedOnBuiltin({ action: "dismiss" });
  });

  it("内置：accept 不带 consequence，报 browser_action_unsupported（不是 browser_consequence_required），不发给主进程", async () => {
    const payload = await expectUnsupportedOnBuiltin({ action: "accept" });
    expect(payload.code).not.toBe("browser_consequence_required");
  });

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

describe("弹窗挂着时其他动作报 browser_dialog_pending", () => {
  // 内置的提示单独写——请用户在 FtAi 窗口里点掉，并要求停下来；不让模型用 browser_dialog（内置不支持）
  it.each([
    ["alert", "browser_read", {}],
    ["confirm", "browser_click", { ref: "e1" }],
    ["prompt", "browser_snapshot", {}],
  ])("%s 挂着时 %s：错误码统一，提示请用户在 FtAi 窗口里点掉、附 nextStep，类型与文字都在边界里", async (type, tool, args) => {
    const builtin = builtinContext({
      invoke: (async () => ({ ok: false, error: { code: "browser_agent_dialog_pending", details: { type, message: FORGED } } })) as never,
    });
    const response = await run(call(tool, { tabId: BUILTIN_TAB, ...args }), { builtin, chrome: chromeContext().context });
    const payload = expectFailureShape(response);
    expect(payload.code).toBe("browser_dialog_pending");
    expect(payload.hint).toMatch(/user/i);
    expect(payload.hint).toContain("FtAi");
    expect(payload.hint).not.toContain("browser_dialog");
    expect(typeof payload.nextStep, "应要求停下来问用户").toBe("string");
    expect(payload.nextStep).toMatch(/stop/i);
    expectOnlyInsideBoundary(response, INJECTION);
    expect(allText(response)).toContain(type);
  });

  it("英文提示同样请用户在 FtAi 窗口里点掉，并附 nextStep", async () => {
    const builtin = builtinContext({
      locale: "en-US",
      invoke: (async () => ({ ok: false, error: { code: "browser_agent_dialog_pending", details: { type: "confirm", message: "Sure?" } } })) as never,
    });
    const chrome = chromeContext();
    chrome.context.locale = "en-US";
    const payload = expectFailureShape(await run(call("browser_click", { tabId: BUILTIN_TAB, ref: "e1" }), { builtin, chrome: chrome.context }));
    expect(payload.code).toBe("browser_dialog_pending");
    expect(payload.hint).toMatch(/user/i);
    expect(payload.hint).toContain("FtAi");
    expect(payload.hint).not.toContain("browser_dialog");
    expect(payload.nextStep).toMatch(/stop/i);
  });

  it("Chrome 一侧同形：扩展带回的弹窗类型与文字也在边界里，失败结果不再多出 params 字段", async () => {
    const chrome = chromeContext();
    chrome.act.mockImplementation(async (params: Record<string, unknown>) => (params.kind === "click"
      ? { ok: false, error: { code: "dialog_pending", params: { code: "dialog_pending", type: "confirm", message: FORGED } } }
      : { ok: true, data: null }));
    const response = await run(call("browser_click", { tabId: CHROME_TAB, ref: "e1" }), { builtin: idleBuiltin(), chrome: chrome.context });
    const payload = expectFailureShape(response);
    expect(payload.code).toBe("browser_dialog_pending");
    expect(payload.hint).toContain("browser_dialog");
    expectOnlyInsideBoundary(response, INJECTION);
    expect(allText(response)).toContain("confirm");
  });

  it("不弹审批卡、也不要权限之外的东西（没有写操作卡）", async () => {
    const builtin = builtinContext({
      invoke: (async () => ({ ok: false, error: { code: "browser_agent_dialog_pending", details: { type: "confirm", message: "确定？" } } })) as never,
    });
    await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), { builtin, chrome: chromeContext().context });
    expect(builtin.requestApproval).not.toHaveBeenCalled();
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
