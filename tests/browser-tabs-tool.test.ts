import { describe, expect, it } from "vitest";
import type { AppLocale } from "@/i18n";
import {
  BUILTIN_TAB, BUILTIN_USER_TAB, CHROME_TAB, CHROME_USER_TAB, CONVERSATION, FORGED, INJECTION, ORIGIN,
  allText, builtinContext, call, chromeContext, expectFailureShape, expectOnlyInsideBoundary, firstText, idleBuiltin, run, unwrapBoundary,
} from "./helpers/browser-tool-fixtures";

/**
 * browser_tabs 一次列出两种浏览器在本对话的标签页。
 * 每条带 browser 字段（builtin / chrome）；字段取两边并集，某浏览器没有的字段不出现；
 * Chrome 未连接时内置照列并注明，不报错；整份列表包进不可信边界。
 * Chrome 版本不符、档位不符、平台不支持与未连接同样处理——内置照列，结果附 Chrome 不可用的新码
 * 与对应提示，不附 nextStep。字段名由实现定，这里只核对码、提示、没有 nextStep。
 */

const POPUP_TAB = "external:instance-a:55";

function listed(response: Awaited<ReturnType<typeof run>>): { tabs: Record<string, unknown>[]; [key: string]: unknown } {
  expect(response?.success, firstText(response)).toBe(true);
  const body = unwrapBoundary(firstText(response));
  expect(body, "整份列表包在一个不可信边界里").not.toBeNull();
  return JSON.parse(body!);
}

const byId = (tabs: Record<string, unknown>[]) => Object.fromEntries(tabs.map((tab) => [tab.id, tab]));

describe("两边都有标签页", () => {
  it("一次列出内置与 Chrome（含小窗）的全部标签页，每条注明浏览器", async () => {
    const chrome = chromeContext();
    chrome.group.push({ id: POPUP_TAB, title: "登录小窗", url: "https://popup.example/login", handedOverOrigin: null, isPopupWindow: true });
    const body = listed(await run(call("browser_tabs"), { builtin: builtinContext(), chrome: chrome.context }));
    const tabs = byId(body.tabs);
    expect(Object.keys(tabs).sort()).toEqual([BUILTIN_TAB, BUILTIN_USER_TAB, CHROME_TAB, CHROME_USER_TAB, POPUP_TAB].sort());
    expect(tabs[BUILTIN_TAB]).toMatchObject({ browser: "builtin" });
    expect(tabs[BUILTIN_USER_TAB]).toMatchObject({ browser: "builtin" });
    expect(tabs[CHROME_TAB]).toMatchObject({ browser: "chrome" });
    expect(tabs[CHROME_USER_TAB]).toMatchObject({ browser: "chrome" });
    expect(tabs[POPUP_TAB]).toMatchObject({ browser: "chrome" });
    expect(chrome.context.browser.groupList).toHaveBeenCalledWith(CONVERSATION);
  });

  it("字段取并集：内置带 active、不带 isPopupWindow；Chrome 不带 active，只有小窗带 isPopupWindow", async () => {
    const chrome = chromeContext();
    chrome.group.push({ id: POPUP_TAB, title: "登录小窗", url: "https://popup.example/login", handedOverOrigin: null, isPopupWindow: true });
    const tabs = byId(listed(await run(call("browser_tabs"), { builtin: builtinContext(), chrome: chrome.context })).tabs);
    expect(tabs[BUILTIN_TAB]).toEqual({ id: BUILTIN_TAB, title: "购物车", url: `${ORIGIN}/cart`, handedOver: false, active: true, browser: "builtin" });
    expect(tabs[BUILTIN_USER_TAB]).toEqual({ id: BUILTIN_USER_TAB, title: "用户的页", url: "https://user.example/inbox", handedOver: true, active: false, browser: "builtin" });
    expect(tabs[CHROME_TAB]).toEqual({ id: CHROME_TAB, title: "FtAi 开的页", url: `${ORIGIN}/start`, handedOver: false, browser: "chrome" });
    expect(tabs[CHROME_USER_TAB]).toEqual({ id: CHROME_USER_TAB, title: "用户拖进来的页", url: "https://user.example/inbox", handedOver: true, browser: "chrome" });
    expect(tabs[POPUP_TAB]).toEqual({ id: POPUP_TAB, title: "登录小窗", url: "https://popup.example/login", handedOver: false, isPopupWindow: true, browser: "chrome" });
  });

  it("列标签页不要权限、不碰页面", async () => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    await run(call("browser_tabs"), { builtin, chrome: chrome.context });
    expect(builtin.requestPermission).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    expect(chrome.act).not.toHaveBeenCalled();
  });
});

describe("只有一边有标签页", () => {
  it("只有内置：只列内置的", async () => {
    const chrome = chromeContext({ group: [] });
    const body = listed(await run(call("browser_tabs"), { builtin: builtinContext(), chrome: chrome.context }));
    expect(body.tabs.map((tab) => tab.browser)).toEqual(["builtin", "builtin"]);
  });

  it("只有 Chrome：只列 Chrome 的", async () => {
    const builtin = builtinContext({ listTabs: (() => []) as never });
    const body = listed(await run(call("browser_tabs"), { builtin, chrome: chromeContext().context }));
    expect(body.tabs.map((tab) => tab.browser)).toEqual(["chrome", "chrome"]);
  });

  it("两边都没有：空列表，不报错", async () => {
    const builtin = builtinContext({ listTabs: (() => []) as never });
    const body = listed(await run(call("browser_tabs"), { builtin, chrome: chromeContext({ group: [] }).context }));
    expect(body.tabs).toEqual([]);
  });
});

type Chrome = ReturnType<typeof chromeContext>;
type Trouble = [label: string, code: string, internal: string, inject: (chrome: Chrome) => void];

/** Chrome 用不了的几种情况：注入方式、期望的新码，以及动作层报同一内部码时用来取「对应提示」的内部码。 */
const TROUBLES: Trouble[] = [
  ["未连接", "browser_chrome_disconnected", "browser_disconnected",
    (chrome) => chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "disconnected" } })],
  ["列分组时 Chrome 断开", "browser_chrome_disconnected", "browser_disconnected",
    (chrome) => chrome.context.browser.groupList.mockResolvedValue({ ok: false, error: { code: "browser_disconnected" } })],
  ["扩展与 FtAi 协议版本不符", "browser_chrome_version_mismatch", "protocol_version_mismatch",
    (chrome) => chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "version_mismatch", upgrade: "extension", appProtocolVersion: 6, extensionProtocolVersion: 5 } })],
  ["扩展与 FtAi 档位不符（查状态时报）", "browser_chrome_channel_mismatch", "extension_channel_mismatch",
    (chrome) => chrome.context.browser.status.mockResolvedValue({ ok: false, error: { code: "extension_channel_mismatch" } })],
  ["扩展与 FtAi 档位不符（列分组时报）", "browser_chrome_channel_mismatch", "extension_channel_mismatch",
    (chrome) => chrome.context.browser.groupList.mockResolvedValue({ ok: false, error: { code: "extension_channel_mismatch" } })],
  ["当前平台不支持", "browser_chrome_unsupported_platform", "unsupported_platform",
    (chrome) => chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "unsupported" } })],
];

/** 同一个码在 Chrome 动作失败时给模型的提示与「停下来」说明（同名同提示），用来核对列标签页里附的是不是对应提示。 */
async function referenceFor(internal: string, locale: AppLocale): Promise<{ hint: string; nextStep?: string }> {
  const chrome = chromeContext();
  chrome.context.locale = locale;
  chrome.act.mockResolvedValue({ ok: false, error: { code: internal } });
  const payload = expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(locale), chrome: chrome.context }));
  expect(typeof payload.hint, "参照：动作失败时应当带提示").toBe("string");
  return { hint: payload.hint, nextStep: payload.nextStep };
}

/** 文字原样出现，或作为 JSON 字符串值（转义后）出现。 */
const mentions = (text: string, needle: string) => text.includes(needle) || text.includes(JSON.stringify(needle).slice(1, -1));

describe("Chrome 用不了时：内置照列，附 Chrome 不可用的新码与对应提示，不附 nextStep", () => {
  for (const locale of ["zh-CN", "en-US"] as const) {
    it.each(TROUBLES)(`${locale}：%s → 内置照列，附 %s 与对应提示，不报错、不要求停下来`, async (_label, code, internal, inject) => {
      const chrome = chromeContext();
      chrome.context.locale = locale;
      inject(chrome);
      const response = await run(call("browser_tabs"), { builtin: builtinContext({ locale }), chrome: chrome.context });
      const body = listed(response);
      expect(body.tabs.map((tab) => tab.id).sort()).toEqual([BUILTIN_TAB, BUILTIN_USER_TAB].sort());
      expect(body.tabs.map((tab) => tab.browser)).toEqual(["builtin", "builtin"]);
      const text = allText(response);
      expect(text).toContain(code);
      const reference = await referenceFor(internal, locale);
      expect(mentions(text, reference.hint), `应附上 ${code} 的提示：${reference.hint}`).toBe(true);
      expect(text).not.toContain("nextStep");
      if (reference.nextStep) expect(mentions(text, reference.nextStep), "不附「停下来问用户」的说明").toBe(false);
    });
  }

  it("Chrome 用不了时列标签页不要权限、不碰页面", async () => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "unsupported" } });
    await run(call("browser_tabs"), { builtin, chrome: chrome.context });
    expect(builtin.requestPermission).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    expect(chrome.act).not.toHaveBeenCalled();
  });

  it("扩展开关关闭（chrome 为空）：只列内置，照样带 browser 字段，也不提 Chrome 未连接或不可用", async () => {
    const response = await run(call("browser_tabs"), { builtin: builtinContext(), chrome: null });
    const body = listed(response);
    expect(body.tabs.map((tab) => tab.browser)).toEqual(["builtin", "builtin"]);
    expect(firstText(response)).not.toMatch(/disconnected/);
    expect(allText(response)).not.toContain("browser_chrome_");
  });
});

describe("整份列表包进不可信边界", () => {
  it("内置与 Chrome 的标题里写着注入文字和伪造的闭合标记：都在边界里，逃不出去", async () => {
    const builtin = builtinContext({
      listTabs: (() => [{ id: BUILTIN_TAB, title: `内置 ${FORGED}`, url: `${ORIGIN}/cart`, handedOver: false, active: true }]) as never,
    });
    const chrome = chromeContext({ group: [{ id: CHROME_TAB, title: `Chrome ${FORGED}`, url: `${ORIGIN}/start`, handedOverOrigin: null }] });
    const response = await run(call("browser_tabs"), { builtin, chrome: chrome.context });
    expectOnlyInsideBoundary(response, INJECTION);
    expect(firstText(response).startsWith("<external_browser-")).toBe(true);
  });

  it("只有内置（开关关闭）时也包", async () => {
    const builtin = builtinContext({
      listTabs: (() => [{ id: BUILTIN_TAB, title: INJECTION, url: `${ORIGIN}/cart`, handedOver: false, active: true }]) as never,
    });
    expectOnlyInsideBoundary(await run(call("browser_tabs"), { builtin, chrome: null }), INJECTION);
  });
});
