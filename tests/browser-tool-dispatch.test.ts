import { beforeEach, describe, expect, it, vi } from "vitest";
import { browserBackendOf } from "./helpers/browser-tool-harness";
import { i18n } from "./helpers/service-messages";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { parseAgentPressAction } from "@shared/browser/agent/browser-agent-ipc-params";
import {
  BUILTIN_OPENED, BUILTIN_TAB, BUILTIN_TARGET, BUILTIN_USER_TAB, CHROME_OPENED_TAB, CHROME_TAB, CHROME_USER_TAB, CONVERSATION, ORIGIN,
  builtinContext, call, chromeContext, expectFailureShape, firstText, idleBuiltin, json, run, unwrapBoundary,
} from "./helpers/browser-tool-fixtures";

/**
 * 分派，以及认不出的编号、Chrome 中途断开、同一轮交替调用。
 *
 * 模型只看到 browser_*：browser_open 看 browser 参数（不填用内置），其余按 tabId 前缀分给对应浏览器，
 * `browser:` → 内置，`external:` → Chrome，认不出 → browser_tab_not_found；扩展开关关闭时 chrome 为 null，
 * `external:` 编号同样报 browser_tab_not_found。
 * 调用不带 consequence；「不审批」指不要权限（requestPermission）；Chrome 打开先要访问权限；
 * Chrome 支持上传；内置页面动作的载荷另带 expectedOrigin，载荷断言只锁目标标识。
 */

/** 内置主进程按契约给出的典型成功数据。 */
function builtinInvokeData(contract: unknown): unknown {
  if (contract === browserAgentIpc.snapshot) return { text: '@e1 [button] "内置按钮"', generation: 1 };
  if (contract === browserAgentIpc.read) return { text: "内置正文", url: `${ORIGIN}/cart`, title: "购物车", truncated: false };
  if (contract === browserAgentIpc.screenshot) return { dataUrl: "data:image/jpeg;base64,BBBB", width: 800, height: 600, scale: 1 };
  if (contract === browserAgentIpc.navigate) return { url: `${ORIGIN}/cart`, title: "购物车" };
  if (contract === browserAgentIpc.select) return { selected: "北京" };
  return null;
}

function realisticBuiltin() {
  // 必须是 vi.fn：用例要断言 invoke 的调用参数（普通 async 函数会覆盖掉 builtinContext 里的 spy）
  return builtinContext({ invoke: vi.fn(async (contract: unknown) => ({ ok: true, data: builtinInvokeData(contract) })) as never });
}

// 审批卡标题取自全局 i18n 语言，固定成中文，与 browser-external-groups-tool、browser-external-tool 一致（不随运行机器的系统语言变）
beforeEach(() => { i18n.global.locale.value = "zh-CN"; });

/** 每个按 tabId 指定标签页的工具，配一组合法参数。 */
const TAB_TOOLS: [string, Record<string, unknown>][] = [
  ["browser_navigate", { url: "https://next.example/a" }],
  ["browser_navigate", { direction: "back" }],
  ["browser_reload", {}],
  ["browser_snapshot", {}],
  ["browser_read", {}],
  ["browser_screenshot", {}],
  ["browser_click", { ref: "e1" }],
  ["browser_hover", { ref: "e1" }],
  ["browser_fill", { ref: "e2", text: "x" }],
  ["browser_type", { ref: "e2", text: "x" }],
  ["browser_select", { ref: "e3", value: "北京" }],
  ["browser_press", { key: "Enter" }],
  ["browser_scroll", { deltaY: 100 }],
  ["browser_wait", { until: "load" }],
  ["browser_dialog", { action: "dismiss" }],
  ["browser_close", {}],
];
/** 内置支持的那部分：browser_dialog 只支持 Chrome（内置弹窗由用户自己点），与 Chrome 不支持上传同理。 */
const BUILTIN_TAB_TOOLS = TAB_TOOLS.filter(([tool]) => tool !== "browser_dialog");

describe("browserBackendOf：按标签页编号前缀选后端", () => {
  it.each([
    ["browser:k3j9x0ab", "builtin"],
    [BUILTIN_TAB, "builtin"],
    ["external:instance-a:12", "chrome"],
    [CHROME_TAB, "chrome"],
  ])("%s → %s", (tabId, expected) => {
    expect(browserBackendOf(tabId)).toBe(expected);
  });

  it.each([["空串", ""], ["没有前缀", "tab-1"], ["别的前缀", "chrome:1"], ["前缀大小写不对", "BROWSER:abc"], ["前缀少了冒号", "browserabc"], ["数字", 42], ["null", null], ["缺省", undefined]])(
    "认不出（%s）→ null", (_label, tabId) => {
      expect(browserBackendOf(tabId as never)).toBeNull();
    });
});

describe("按 tabId 前缀分给对应的浏览器", () => {
  it.each(BUILTIN_TAB_TOOLS)("内置标签页上的 %s %j：交给内置浏览器，Chrome 一点不碰", async (tool, args) => {
    const builtin = realisticBuiltin();
    const chrome = chromeContext();
    const response = await run(call(tool, { tabId: BUILTIN_TAB, ...args }), { builtin, chrome: chrome.context });
    expect(builtin.resolveTab.mock.calls.length + builtin.closeTab.mock.calls.length).toBeGreaterThan(0);
    for (const method of ["status", "groupList", "act", "readTab", "openTab", "closeTab"] as const) {
      expect(chrome.context.browser[method], method).not.toHaveBeenCalled();
    }
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    if (response?.success === false) expect(json(response).code).not.toBe("browser_tab_not_found");
  });

  // 内置不在上面那组里：内置标签页上的 browser_dialog 报不支持、不发命令
  it("内置标签页上的 browser_dialog：报 browser_action_unsupported，内置不发命令，Chrome 一点不碰", async () => {
    const builtin = realisticBuiltin();
    const chrome = chromeContext();
    const payload = expectFailureShape(await run(call("browser_dialog", { tabId: BUILTIN_TAB, action: "dismiss" }), { builtin, chrome: chrome.context }));
    expect(payload.code).toBe("browser_action_unsupported");
    expect(builtin.invoke).not.toHaveBeenCalled();
    for (const method of ["status", "groupList", "act", "readTab", "openTab", "closeTab"] as const) {
      expect(chrome.context.browser[method], method).not.toHaveBeenCalled();
    }
  });

  it.each(TAB_TOOLS)("Chrome 标签页上的 %s %j：交给 Chrome，内置浏览器一点不碰", async (tool, args) => {
    const chrome = chromeContext({ dialog: { type: "alert", message: "x" } });
    const response = await run(call(tool, { tabId: CHROME_TAB, ...args }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success, firstText(response)).toBe(true);
    expect(chrome.context.browser.groupList).toHaveBeenCalledWith(CONVERSATION);
  });

  it("内置标签页的动作带着主进程需要的目标（tabId 与 webContentsId）发出", async () => {
    const builtin = realisticBuiltin();
    await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), { builtin, chrome: chromeContext().context });
    expect(builtin.resolveTab).toHaveBeenCalledWith(BUILTIN_TAB);
    // 页面动作的载荷另带审批时的站点 expectedOrigin，这里只锁目标标识
    expect(builtin.invoke).toHaveBeenCalledWith(browserAgentIpc.snapshot, expect.objectContaining(BUILTIN_TARGET));
  });

  it("Chrome 标签页的动作带着对话 ID、标题和标签页编号发给动作层", async () => {
    const chrome = chromeContext();
    await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(chrome.performed()).toEqual([expect.objectContaining({ ...CONVERSATION, tabId: CHROME_TAB, kind: "snapshot" })]);
  });
});

describe("认不出的编号", () => {
  it.each([
    ["没有前缀", "tab-1"],
    ["空串", ""],
    ["别的前缀", "chrome:1"],
    ["external 前缀但格式不对", "external:%%%"],
    ["不是字符串", 42],
  ])("%s（%j）：报 browser_tab_not_found 并提示先 browser_tabs，两边都不碰", async (_label, tabId) => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    const response = await run(call("browser_click", { tabId, ref: "e1" }), { builtin, chrome: chrome.context });
    const payload = expectFailureShape(response);
    expect(payload.code).toBe("browser_tab_not_found");
    expect(payload.hint).toContain("browser_tabs");
    expect(builtin.resolveTab).not.toHaveBeenCalled();
    expect(builtin.requestPermission).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    expect(chrome.act).not.toHaveBeenCalled();
  });

  it.each(["browser_read", "browser_snapshot", "browser_close", "browser_navigate"])("%s 缺 tabId：报 browser_tab_not_found", async (tool) => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    const payload = expectFailureShape(await run(call(tool, { url: "https://b.example/" }), { builtin, chrome: chrome.context }));
    expect(payload.code).toBe("browser_tab_not_found");
    expect(builtin.invoke).not.toHaveBeenCalled();
    expect(builtin.closeTab).not.toHaveBeenCalled();
    expect(chrome.act).not.toHaveBeenCalled();
  });

  it("内置编号不属于本对话：browser_tab_not_found，不审批、不碰页面", async () => {
    const builtin = builtinContext();
    const payload = expectFailureShape(await run(call("browser_click", { tabId: "browser:other", ref: "e1" }), { builtin, chrome: chromeContext().context }));
    expect(payload.code).toBe("browser_tab_not_found");
    expect(builtin.requestPermission).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
  });

  it("Chrome 编号不在本对话分组：browser_tab_not_in_group，提示请用户拖进分组，不审批、不动作", async () => {
    const chrome = chromeContext();
    const payload = expectFailureShape(await run(call("browser_click", { tabId: "external:instance-a:999", ref: "e1" }), { builtin: idleBuiltin(), chrome: chrome.context }));
    expect(payload.code).toBe("browser_tab_not_in_group");
    expect(payload.hint).toContain("drag");
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    expect(chrome.performed()).toEqual([]);
  });

  it("扩展开关关闭（chrome 为空）：external: 编号报 browser_tab_not_found，内置不碰", async () => {
    const builtin = builtinContext();
    const payload = expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin, chrome: null }));
    expect(payload.code).toBe("browser_tab_not_found");
    expect(builtin.resolveTab).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
  });

  it("扩展开关关闭：内置标签页照常工作", async () => {
    const builtin = realisticBuiltin();
    const response = await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), { builtin, chrome: null });
    expect(response?.success).toBe(true);
    expect(builtin.invoke).toHaveBeenCalledWith(browserAgentIpc.snapshot, expect.objectContaining(BUILTIN_TARGET));
  });
});

describe("browser_open 选浏览器", () => {
  it.each([["不填 browser", {}], ["browser: builtin", { browser: "builtin" }]])("%s：在内置浏览器新开标签页，Chrome 不碰", async (_label, extra) => {
    const builtin = realisticBuiltin();
    const chrome = chromeContext();
    const response = await run(call("browser_open", { url: "https://example.com/", ...extra }), { builtin, chrome: chrome.context });
    expect(response?.success).toBe(true);
    expect(builtin.openTab).toHaveBeenCalledOnce();
    expect(builtin.invoke).toHaveBeenCalledWith(browserAgentIpc.navigate, { ...BUILTIN_OPENED, action: "open", url: "https://example.com/" });
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    const body = unwrapBoundary(firstText(response));
    expect(body, "打开的结果整份包在不可信边界里").not.toBeNull();
    expect(JSON.parse(body!)).toMatchObject({ tabId: BUILTIN_OPENED.tabId });
  });

  it("browser: chrome：在 Chrome 的对话分组里打开（先按站点审批），返回 Chrome 的标签页编号；内置不碰", async () => {
    const chrome = chromeContext();
    const response = await run(call("browser_open", { url: `${ORIGIN}/report`, browser: "chrome" }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success).toBe(true);
    // 先按站点要访问权限，不出审批卡
    expect(chrome.context.requestPermission).toHaveBeenCalledWith({ kind: "access", origin: ORIGIN, url: `${ORIGIN}/report` });
    expect(chrome.context.requestApproval).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).toHaveBeenCalledExactlyOnceWith({ ...CONVERSATION, url: `${ORIGIN}/report` });
    const body = unwrapBoundary(firstText(response));
    expect(body).not.toBeNull();
    expect(JSON.parse(body!)).toMatchObject({ tabId: CHROME_OPENED_TAB });
  });

  it("之后的读取、点击都作用在 Chrome 打开的那一页上", async () => {
    const chrome = chromeContext({ group: [{ id: CHROME_OPENED_TAB, title: "打开的标题", url: `${ORIGIN}/report`, handedOverOrigin: null }] });
    const backends = { builtin: idleBuiltin(), chrome: chrome.context };
    const opened = JSON.parse(unwrapBoundary(firstText(await run(call("browser_open", { url: `${ORIGIN}/report`, browser: "chrome" }), backends)))!);
    await run(call("browser_read", { tabId: opened.tabId }), backends);
    await run(call("browser_click", { tabId: opened.tabId, ref: "e1" }), backends);
    expect(chrome.context.browser.readTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: CHROME_OPENED_TAB }));
    expect(chrome.performed()).toEqual([expect.objectContaining({ tabId: CHROME_OPENED_TAB, kind: "click" })]);
  });

  // 开关关闭时传 browser: chrome 与取值认不出同样处理——browser_invalid_params，field 指向 browser
  it("扩展开关关闭时传 browser: chrome：browser_invalid_params，details.field 指向 browser；哪个浏览器都不打开（不自行换成内置）", async () => {
    const builtin = builtinContext();
    const payload = expectFailureShape(await run(call("browser_open", { url: "https://example.com/", browser: "chrome" }), { builtin, chrome: null }));
    expect(payload.code).toBe("browser_invalid_params");
    expect(payload.details).toMatchObject({ field: "browser" });
    expect(builtin.openTab).not.toHaveBeenCalled();
    expect(builtin.invoke).not.toHaveBeenCalled();
  });

  it.each([["别的浏览器名", "firefox"], ["空串", ""], ["不是字符串", 42], ["对象", { name: "chrome" }]])(
    "browser 取值认不出（%s）：browser_invalid_params，details.field 指向 browser，什么都不打开", async (_label, value) => {
      const builtin = builtinContext();
      const chrome = chromeContext();
      const payload = expectFailureShape(await run(call("browser_open", { url: "https://example.com/", browser: value }), { builtin, chrome: chrome.context }));
      expect(payload.code).toBe("browser_invalid_params");
      expect(payload.details).toMatchObject({ field: "browser" });
      expect(builtin.openTab).not.toHaveBeenCalled();
      expect(builtin.invoke).not.toHaveBeenCalled();
      expect(chrome.context.requestPermission).not.toHaveBeenCalled();
      expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    });

  it("扩展开关关闭时 browser 取值认不出：同样 browser_invalid_params（field = browser），内置不打开", async () => {
    const builtin = builtinContext();
    const payload = expectFailureShape(await run(call("browser_open", { url: "https://example.com/", browser: "firefox" }), { builtin, chrome: null }));
    expect(payload.code).toBe("browser_invalid_params");
    expect(payload.details).toMatchObject({ field: "browser" });
    expect(builtin.openTab).not.toHaveBeenCalled();
  });

  it("用 Chrome 打开本地文件：browser_action_unsupported，要求停下来问用户；不审批、不打开，也不换到内置", async () => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    const payload = expectFailureShape(await run(call("browser_open", { url: "file:///tmp/report.html", browser: "chrome" }), { builtin, chrome: chrome.context }));
    expect(payload.code).toBe("browser_action_unsupported");
    expect(String(payload.nextStep ?? "")).toMatch(/stop/i);
    expect(chrome.context.requestPermission).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(builtin.openTab).not.toHaveBeenCalled();
  });

  it("内置打开本地文件照常（回归）", async () => {
    const builtin = realisticBuiltin();
    const response = await run(call("browser_open", { url: "file:///tmp/report.html" }), { builtin, chrome: chromeContext().context });
    expect(response?.success).toBe(true);
    expect(builtin.openTab).toHaveBeenCalledOnce();
  });

  it("Chrome 没连上时用 Chrome 打开：browser_chrome_disconnected 并要求停下来问用户，不自行换成内置", async () => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "disconnected" } });
    const payload = expectFailureShape(await run(call("browser_open", { url: `${ORIGIN}/`, browser: "chrome" }), { builtin, chrome: chrome.context }));
    expect(payload.code).toBe("browser_chrome_disconnected");
    expect(String(payload.nextStep ?? "")).toMatch(/stop/i);
    expect(builtin.openTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
  });
});

describe("browser_upload 两种浏览器都支持", () => {
  it("Chrome 标签页上上传：交给 Chrome 动作层（upload），内置浏览器一点不碰", async () => {
    const chrome = chromeContext();
    const response = await run(call("browser_upload", { tabId: CHROME_TAB, ref: "e1", paths: ["/tmp/a.png"] }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success, firstText(response)).toBe(true);
    expect(chrome.performed()).toEqual([expect.objectContaining({ tabId: CHROME_TAB, kind: "upload", ref: "e1", paths: ["/tmp/a.png"] })]);
  });

  it("内置标签页上上传照常（回归）", async () => {
    const builtin = builtinContext();
    const response = await run(call("browser_upload", { tabId: BUILTIN_TAB, ref: "e3", paths: ["/tmp/a.png"] }), { builtin, chrome: chromeContext().context });
    expect(response?.success).toBe(true);
    expect(builtin.invoke).toHaveBeenCalledWith(browserAgentIpc.upload, expect.objectContaining({ ...BUILTIN_TARGET, ref: "e3", paths: ["/tmp/a.png"] }));
  });
});

describe("browser_close 维持各自现状", () => {
  it("内置：agent 开的关掉；用户的报 browser_tab_not_closable", async () => {
    const builtin = builtinContext();
    const chrome = chromeContext();
    expect(json(await run(call("browser_close", { tabId: BUILTIN_TAB }), { builtin, chrome: chrome.context }))).toEqual({ status: "ok", result: "closed" });
    const refused = expectFailureShape(await run(call("browser_close", { tabId: BUILTIN_USER_TAB }), { builtin, chrome: chrome.context }));
    expect(refused.code).toBe("browser_tab_not_closable");
    expect(chrome.act).not.toHaveBeenCalled();
  });

  it("Chrome：FtAi 开的页经动作层关掉（closed）；用户拖进来的只移出分组（released）", async () => {
    const chrome = chromeContext();
    const backends = { builtin: idleBuiltin(), chrome: chrome.context };
    expect(json(await run(call("browser_close", { tabId: CHROME_TAB }), backends))).toEqual({ status: "ok", result: "closed" });
    expect(json(await run(call("browser_close", { tabId: CHROME_USER_TAB }), backends))).toEqual({ status: "ok", result: "released" });
    expect(chrome.context.browser.closeTab).toHaveBeenCalledExactlyOnceWith({ ...CONVERSATION, tabId: CHROME_USER_TAB });
  });

  it("Chrome：被「离开此网站？」拦下仍返回 not_closed", async () => {
    const chrome = chromeContext();
    chrome.act.mockImplementation(async (params: Record<string, unknown>) => (params.kind === "close"
      ? { ok: true, data: { closed: false, dialog: { type: "beforeunload", message: "" } } }
      : { ok: true, data: null }));
    const response = await run(call("browser_close", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(firstText(response)).toContain("not_closed");
  });
});

describe("修饰键两边都不区分大小写", () => {
  it("内置：Shift 写成大写也能按，发给主进程的修饰键能通过主进程校验", async () => {
    const builtin = builtinContext();
    const response = await run(call("browser_press", { tabId: BUILTIN_TAB, key: "Enter", modifiers: ["Shift"] }), { builtin, chrome: chromeContext().context });
    expect(response?.success).toBe(true);
    const [, payload] = builtin.invoke.mock.calls[0]!;
    expect(parseAgentPressAction(payload)).toMatchObject({ ok: true, value: { modifiers: ["shift"] } });
  });

  it("Chrome：Shift 写成大写照常转给动作层（回归）", async () => {
    const chrome = chromeContext();
    const response = await run(call("browser_press", { tabId: CHROME_TAB, key: "Enter", modifiers: ["Shift"] }), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(response?.success).toBe(true);
    expect(chrome.performed()).toEqual([expect.objectContaining({ kind: "press", key: "Enter" })]);
  });
});

describe("同一轮里两种浏览器交替调用", () => {
  it("依次交替：每一步都落到自己的浏览器，结果互不串", async () => {
    const builtin = realisticBuiltin();
    const chrome = chromeContext();
    const backends = { builtin, chrome: chrome.context };
    const first = await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), backends);
    const second = await run(call("browser_snapshot", { tabId: CHROME_TAB }), backends);
    await run(call("browser_click", { tabId: BUILTIN_TAB, ref: "e1" }), backends);
    await run(call("browser_click", { tabId: CHROME_TAB, ref: "e1" }), backends);
    expect(firstText(first)).toContain("内置按钮");
    expect(firstText(first)).not.toContain("提交");
    expect(firstText(second)).toContain("提交");
    expect(firstText(second)).not.toContain("内置按钮");
    expect(builtin.invoke.mock.calls.map(([contract]) => contract)).toEqual([browserAgentIpc.snapshot, browserAgentIpc.click]);
    expect(chrome.performed().map((params) => params.kind)).toEqual(["snapshot", "click"]);
  });

  it("并发：内置那一步慢，Chrome 那一步先回来，两边结果各归各", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const builtin = builtinContext({
      invoke: (async (contract: unknown) => { await gate; return { ok: true, data: builtinInvokeData(contract) }; }) as never,
    });
    const chrome = chromeContext();
    const backends = { builtin, chrome: chrome.context };
    const slow = run(call("browser_snapshot", { tabId: BUILTIN_TAB }), backends);
    slow.catch(() => {});   // 先等快的那一步；慢的那一步的失败留到下面再断言
    const fast = await run(call("browser_snapshot", { tabId: CHROME_TAB }), backends);
    release();
    expect(firstText(fast)).toContain("提交");
    expect(firstText(await slow)).toContain("内置按钮");
  });
});

describe("Chrome 中途断开", () => {
  it("连接状态是已连接，动作层却报断开：browser_chrome_disconnected 并要求停下来问用户，不换到内置", async () => {
    const chrome = chromeContext();
    chrome.act.mockResolvedValue({ ok: false, error: { code: "browser_disconnected" } });
    const payload = expectFailureShape(await run(call("browser_click", { tabId: CHROME_TAB, ref: "e1" }), { builtin: idleBuiltin(), chrome: chrome.context }));
    expect(payload.code).toBe("browser_chrome_disconnected");
    expect(String(payload.nextStep ?? "")).toMatch(/stop/i);
  });

  it("列分组时断开：browser_chrome_disconnected，不动作", async () => {
    const chrome = chromeContext();
    chrome.context.browser.groupList.mockResolvedValue({ ok: false, error: { code: "browser_disconnected" } });
    const payload = expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(), chrome: chrome.context }));
    expect(payload.code).toBe("browser_chrome_disconnected");
    expect(chrome.performed()).toEqual([]);
  });

  it("Chrome 断开不影响同一轮里的内置调用", async () => {
    const builtin = realisticBuiltin();
    const chrome = chromeContext();
    chrome.context.browser.status.mockResolvedValue({ ok: true, data: { state: "disconnected" } });
    const backends = { builtin, chrome: chrome.context };
    expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), backends));
    expect((await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), backends))?.success).toBe(true);
  });
});
