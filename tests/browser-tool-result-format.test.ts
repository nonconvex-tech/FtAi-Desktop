import { describe, expect, it } from "vitest";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import {
  BUILTIN_OPENED, BUILTIN_TAB, CHROME_TAB, FORGED, INJECTION, ORIGIN,
  allText, builtinContext, call, chromeContext, expectFailureShape, expectOnlyInsideBoundary, firstText, idleBuiltin, json, run, unwrapBoundary,
} from "./helpers/browser-tool-fixtures";

/**
 * 结果格式只有一套，与 Chrome 的包法一致。
 * 内置的包边界位置逐个覆盖：browser_tabs（见 browser-tabs-tool）、browser_open、
 * browser_navigate 与 browser_reload（两条路径）、browser_select 的选中项、element_occluded 的遮挡描述、
 * option_not_found 的可选项、命令失败时来自页面的 message。网页文字里一律放伪造的闭合标记。
 * 另有：两边 browser_read 同一结构；截图、被拒绝的结果两边同形。
 */

function builtinReturning(contract: unknown, result: { ok: true; data: unknown } | { ok: false; error: Record<string, unknown> }) {
  return builtinContext({
    invoke: (async (called: unknown) => (called === contract ? result : { ok: true, data: null })) as never,
  });
}

const builtinRun = (builtin: ReturnType<typeof builtinContext>, tool: string, args: Record<string, unknown> = {}) =>
  run(call(tool, tool === "browser_open" ? args : { tabId: BUILTIN_TAB, ...args }), { builtin, chrome: chromeContext().context });

describe("内置补上的不可信边界", () => {
  it("browser_open：到达页面的标题在边界里（整份结果包住），新标签页编号照样读得到", async () => {
    const builtin = builtinReturning(browserAgentIpc.navigate, { ok: true, data: { url: "https://example.com/", title: FORGED, httpStatus: 200 } });
    const response = await builtinRun(builtin, "browser_open", { url: "https://example.com" });
    expectOnlyInsideBoundary(response, INJECTION);
    const body = JSON.parse(unwrapBoundary(firstText(response))!);
    expect(body).toMatchObject({ tabId: BUILTIN_OPENED.tabId, url: "https://example.com/", httpStatus: 200 });
  });

  it.each([[{ url: "https://b.example/" }], [{ direction: "back" }], [{ direction: "forward" }]])("browser_navigate %j：标题在边界里", async (args) => {
    const builtin = builtinReturning(browserAgentIpc.navigate, { ok: true, data: { url: "https://b.example/", title: FORGED } });
    const response = await builtinRun(builtin, "browser_navigate", args);
    expectOnlyInsideBoundary(response, INJECTION);
    expect(unwrapBoundary(firstText(response))).not.toBeNull();
  });

  it("browser_reload 普通刷新：标题在边界里", async () => {
    const builtin = builtinReturning(browserAgentIpc.navigate, { ok: true, data: { url: `${ORIGIN}/cart`, title: FORGED } });
    const response = await builtinRun(builtin, "browser_reload");
    expectOnlyInsideBoundary(response, INJECTION);
    expect(unwrapBoundary(firstText(response))).not.toBeNull();
  });

  it("browser_reload 重建页面进程后（标题取自标签页）：标题同样在边界里", async () => {
    const builtin = builtinContext({
      agentCommandTimedOut: () => true,
      listTabs: (() => [{ id: BUILTIN_TAB, title: FORGED, url: `${ORIGIN}/cart`, handedOver: false, active: true }]) as never,
    });
    const response = await builtinRun(builtin, "browser_reload");
    expect(builtin.recreateGuest).toHaveBeenCalled();
    expectOnlyInsideBoundary(response, INJECTION);
    expect(unwrapBoundary(firstText(response))).not.toBeNull();
  });

  it("browser_select：选中项在边界里，状态仍在边界外可读", async () => {
    const builtin = builtinReturning(browserAgentIpc.select, { ok: true, data: { selected: FORGED } });
    const response = await builtinRun(builtin, "browser_select", { ref: "e3", value: "北京" });
    expectOnlyInsideBoundary(response, INJECTION);
    expect(json(response).status).toBe("ok");
  });

  it("element_occluded：遮挡者的描述在边界里，错误码与提示在边界外", async () => {
    const builtin = builtinReturning(browserAgentIpc.click, { ok: false, error: { code: "browser_agent_element_occluded", details: { blockedBy: `dialog: ${FORGED}` } } });
    const response = await builtinRun(builtin, "browser_click", { ref: "e1" });
    expectOnlyInsideBoundary(response, INJECTION);
    const payload = expectFailureShape(response);
    expect(payload.code).toBe("browser_element_occluded");
    expect(payload.hint).toBeTruthy();
  });

  it("option_not_found：可选项在边界里", async () => {
    const builtin = builtinReturning(browserAgentIpc.select, { ok: false, error: { code: "browser_agent_option_not_found", details: { options: ["上海", FORGED] } } });
    const response = await builtinRun(builtin, "browser_select", { ref: "e3", value: "北京" });
    expectOnlyInsideBoundary(response, INJECTION);
    expect(expectFailureShape(response).code).toBe("browser_option_not_found");
  });

  it.each([
    ["页面脚本报错（命令失败）", browserAgentIpc.read, "browser_read", {}, "browser_agent_command_failed", "browser_command_failed"],
    ["导航失败的 errorText", browserAgentIpc.navigate, "browser_navigate", { url: "https://b.example/" }, "browser_agent_navigation_failed", "browser_navigation_failed"],
  ] as const)("%s：message 在边界里", async (_label, contract, tool, args, internal, expected) => {
    const builtin = builtinReturning(contract, { ok: false, error: { code: internal, message: FORGED } });
    const response = await builtinRun(builtin, tool, args);
    expectOnlyInsideBoundary(response, INJECTION);
    expect(expectFailureShape(response).code).toBe(expected);
  });

  it("message 与错误码相同（主进程没给调试信息）：不带 message，也没有边界块", async () => {
    const builtin = builtinReturning(browserAgentIpc.read, { ok: false, error: { code: "browser_agent_command_failed", message: "browser_agent_command_failed" } });
    const response = await builtinRun(builtin, "browser_read");
    const payload = expectFailureShape(response);
    expect(payload).not.toHaveProperty("message");
    expect(allText(response)).not.toContain("<external_browser-");
  });

  it("没有网页文字的普通成功（悬停）：不多包", async () => {
    const response = await builtinRun(builtinContext(), "browser_hover", { ref: "e1" });
    expect(json(response)).toMatchObject({ status: "ok" });
    expect(allText(response)).not.toContain("<external_browser-");
  });
});

describe("两边 browser_read 同一结构", () => {
  const PAGE = { url: `${ORIGIN}/actual`, title: "实际标题", text: "正文第一段" };
  const lines = (text: string) => {
    const body = unwrapBoundary(text);
    expect(body, "读取结果整份包在边界里").not.toBeNull();
    return body!.split("\n");
  };

  it("网址、标题、正文的标签一致，顺序一致", async () => {
    const builtin = builtinContext({
      listTabs: (() => [{ id: BUILTIN_TAB, title: PAGE.title, url: PAGE.url, handedOver: false, active: true }]) as never,
      invoke: (async (contract: unknown) => (contract === browserAgentIpc.read
        ? { ok: true, data: { ...PAGE, truncated: false } }
        : { ok: true, data: null })) as never,
    });
    const chrome = chromeContext({ group: [{ id: CHROME_TAB, title: PAGE.title, url: PAGE.url, handedOverOrigin: null }] });
    chrome.context.browser.readTab.mockResolvedValue({ ok: true, data: { tabId: CHROME_TAB, ...PAGE, truncated: false } });
    const fromBuiltin = lines(firstText(await run(call("browser_read", { tabId: BUILTIN_TAB }), { builtin, chrome: chrome.context })));
    const fromChrome = lines(firstText(await run(call("browser_read", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context })));
    const expected = [
      `<browser__document__url>${PAGE.url}</browser__document__url>`,
      `<browser__document__title>${PAGE.title}</browser__document__title>`,
      `<browser__document__content>${PAGE.text}</browser__document__content>`,
    ];
    expect(fromBuiltin).toEqual(expected);
    expect(fromChrome).toEqual(expected);
  });

  it("Chrome 截断时末尾带 <browser__truncated />（回归）", async () => {
    const chrome = chromeContext();
    chrome.context.browser.readTab.mockResolvedValue({ ok: true, data: { tabId: CHROME_TAB, ...PAGE, truncated: true } });
    const body = lines(firstText(await run(call("browser_read", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context })));
    expect(body.at(-1)).toBe("<browser__truncated />");
  });

  it("正文里伪造的闭合标记逃不出边界（内置）", async () => {
    const builtin = builtinContext({
      invoke: (async (contract: unknown) => (contract === browserAgentIpc.read
        ? { ok: true, data: { ...PAGE, text: FORGED, truncated: false } }
        : { ok: true, data: null })) as never,
    });
    expectOnlyInsideBoundary(await run(call("browser_read", { tabId: BUILTIN_TAB }), { builtin, chrome: null }), INJECTION);
  });
});

describe("截图与被拒绝：两边同形", () => {
  it("截图：图片 + {status, width, height, scale}，两边一样", async () => {
    const shot = { dataUrl: "data:image/jpeg;base64,AAAA", width: 800, height: 600, scale: 1 };
    const builtin = builtinReturning(browserAgentIpc.screenshot, { ok: true, data: shot });
    const chrome = chromeContext();
    const fromBuiltin = await run(call("browser_screenshot", { tabId: BUILTIN_TAB }), { builtin, chrome: chrome.context });
    const fromChrome = await run(call("browser_screenshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context });
    for (const response of [fromBuiltin, fromChrome]) {
      expect(response?.success).toBe(true);
      expect(response?.contentItems[0]).toEqual({ type: "inputImage", imageUrl: shot.dataUrl });
      expect(JSON.parse(firstText(response))).toEqual({ status: "ok", width: 800, height: 600, scale: 1 });
    }
  });

  // 被拒绝来自站点访问权限（requestPermission），没有写操作卡
  it("被拒绝：两边都是 {status: declined, decision}，作为正常结果返回", async () => {
    const builtin = builtinContext({ requestPermission: (async () => ({ result: "declined", decision: "decline" })) as never });
    const chrome = chromeContext();
    chrome.context.requestPermission.mockResolvedValue({ result: "declined", decision: "decline" });
    const fromBuiltin = await run(call("browser_click", { tabId: BUILTIN_TAB, ref: "e1" }), { builtin, chrome: chrome.context });
    const fromChrome = await run(call("browser_click", { tabId: CHROME_TAB, ref: "e1" }), { builtin: idleBuiltin(), chrome: chrome.context });
    for (const response of [fromBuiltin, fromChrome]) {
      expect(response?.success).toBe(true);
      expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    }
  });
});
