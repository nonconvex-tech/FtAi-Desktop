import { test, expect, vi } from "vitest";
import { handleBrowserDynamicTool } from "./helpers/browser-tool-harness";
import type { BrowserToolContext } from "@/services/browser-tool.service";
import { BROWSER_AGENT_TOOL_NAMESPACE } from "@shared/browser/agent/browser-agent-contract";
import { NONCE, firstText, unwrapBoundary } from "./helpers/browser-tool-fixtures";

const TARGET = { tabId: "browser:a1b2c3", webContentsId: 7 };
const NEW_GUEST_ID = 8;

const OPENED = { tabId: "browser:new1", webContentsId: 11 };

function context(overrides: Partial<BrowserToolContext> = {}): BrowserToolContext & {
  resolveTab: ReturnType<typeof vi.fn>;
  openTab: ReturnType<typeof vi.fn>;
  closeTab: ReturnType<typeof vi.fn>;
  noteAgentAction: ReturnType<typeof vi.fn>;
  requestApproval: ReturnType<typeof vi.fn>;
  requestPermission: ReturnType<typeof vi.fn>;
  userSiteOrigin: ReturnType<typeof vi.fn>;
  invoke: ReturnType<typeof vi.fn>;
  withTabArmedForCapture: ReturnType<typeof vi.fn>;
  markAgentCommandTimedOut: ReturnType<typeof vi.fn>;
  recreateGuest: ReturnType<typeof vi.fn>;
} {
  return {
    locale: "zh-CN",
    resolveTab: vi.fn(async (tabId: string) => (
      tabId === TARGET.tabId ? { status: "ok", target: TARGET } : { status: "not_found" }
    )),
    openTab: vi.fn(async () => OPENED),
    lastUserInteractionAtMs: () => null,
    noteAgentAction: vi.fn(),
    closeTab: vi.fn(() => "closed"),
    listTabs: () => [{ id: TARGET.tabId, url: "https://shop.example.com/cart", title: "购物车", handedOver: false, active: true }],
    requestApproval: vi.fn(async () => "accept" as const),
    // 动手前按站点要访问权限，缺省放行；用户站点缺省没有
    requestPermission: vi.fn(async () => ({ result: "allowed" })),
    userSiteOrigin: vi.fn(() => null),
    invoke: vi.fn(async () => ({ ok: true, data: null })),
    withTabArmedForCapture: vi.fn(async (_tabId: string, run: () => Promise<unknown>) => await run()),
    agentCommandTimedOut: () => false,
    markAgentCommandTimedOut: vi.fn(),
    recreateGuest: vi.fn(async () => NEW_GUEST_ID),
    nonce: () => NONCE,
    wait: async () => {},
    ...overrides,
  } as never;
}

/** 针对单个标签页的工具默认带上 TARGET 的 tabId（必填）；新开标签页与列表不需要。 */
function call(tool: string, args: Record<string, unknown> = {}) {
  const needsTab = tool !== "browser_open" && tool !== "browser_tabs" && !("tabId" in args);
  return { namespace: BROWSER_AGENT_TOOL_NAMESPACE, tool, arguments: needsTab ? { tabId: TARGET.tabId, ...args } : args };
}

/**
 * 统一入口 handleBrowserDynamicTool(call, { builtin, chrome })。这里只测内置一侧，chrome 给空（同扩展开关关闭）。
 */
function handleBuiltin(toolCall: { namespace?: string; tool: string; arguments?: unknown }, ctx: BrowserToolContext) {
  return (handleBrowserDynamicTool as unknown as (c: unknown, b: unknown) => ReturnType<typeof handleBrowserDynamicTool>)(toolCall, { builtin: ctx, chrome: null });
}

function payload(response: Awaited<ReturnType<typeof handleBrowserDynamicTool>>) {
  const item = response?.contentItems[0];
  return item?.type === "inputText" ? JSON.parse(item.text) : null;
}

/** 打开、导航、刷新、列标签页的结果整份包在不可信边界里，取出边界里的 JSON。 */
function bounded(response: Awaited<ReturnType<typeof handleBrowserDynamicTool>>) {
  const body = unwrapBoundary(firstText(response));
  expect(body, "结果应整份包在不可信边界里").not.toBeNull();
  return JSON.parse(body!);
}

// 打开网址按目标站点要访问权限（不是写操作卡）
test("打开网址不要求 consequence、不弹写操作卡，按目标站点要访问权限", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: true, data: { url: "https://example.com/", title: "Example", httpStatus: 200 } })),
  });
  const result = bounded(await handleBuiltin(call("browser_open", { url: "https://example.com" }), ctx));
  // 拆出边界后的 JSON 逐字段比对（与 browser_tabs 口径一致），不许多出字段
  expect(result).toStrictEqual({ tabId: OPENED.tabId, url: "https://example.com/", title: "Example", httpStatus: 200 });
  expect(ctx.requestApproval).not.toHaveBeenCalled();
  expect(ctx.requestPermission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "access", origin: "https://example.com" }));
});

// 没有写操作卡：页面动作按当前站点要访问权限
test("页面动作按当前站点要访问权限（站点、页面网址），不弹写操作卡", async () => {
  const ctx = context();
  await handleBuiltin(call("browser_fill", { ref: "e2", text: "x" }), ctx);
  expect(ctx.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://shop.example.com", url: "https://shop.example.com/cart" });
  expect(ctx.requestApproval).not.toHaveBeenCalled();
});

// 本机文件不问
test("file: 页面上的动作不要权限，照常执行", async () => {
  const ctx = context({
    listTabs: () => [{ id: TARGET.tabId, url: "file:///tmp/report.html", title: "报告", handedOver: false, active: true }],
  });
  await handleBuiltin(call("browser_click", { ref: "e1" }), ctx);
  expect(ctx.requestPermission).not.toHaveBeenCalled();
  expect(ctx.invoke).toHaveBeenCalledOnce();
});

test("用户拒绝作为正常结果返回，且不发 IPC", async () => {
  const ctx = context({ requestPermission: vi.fn(async () => ({ result: "declined", decision: "decline" })) });
  const result = payload(await handleBuiltin(call("browser_press", { key: "Enter" }), ctx));
  expect(result).toStrictEqual({ status: "declined", decision: "decline" });
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("截图结果把 scale 一并交给模型", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: true, data: { dataUrl: "data:image/jpeg;base64,AA==", width: 800, height: 600, scale: 1 } })),
  });
  const response = await handleBuiltin(call("browser_screenshot"), ctx);
  expect(response?.contentItems[0]?.type).toBe("inputImage");
  const meta = response?.contentItems[1];
  expect(meta?.type === "inputText" ? JSON.parse(meta.text) : null).toStrictEqual({
    status: "ok",
    width: 800,
    height: 600,
    scale: 1,
  });
});

// —— 命令超时与重新加载 ——

test("重建后等加载到上限也按已停下处理，照常返回地址与标题", async () => {
  const ctx = context({
    agentCommandTimedOut: () => true,
    invoke: vi.fn(async () => ({ ok: false, error: { code: "browser_agent_wait_timeout" } })),
  });
  const result = bounded(await handleBuiltin(call("browser_reload"), ctx));
  expect(result).toStrictEqual({ url: "https://shop.example.com/cart", title: "购物车" });
});

test("重建后新页面没挂上：返回标签页不可用", async () => {
  const ctx = context({
    agentCommandTimedOut: () => true,
    recreateGuest: vi.fn(async () => null),
  });
  const result = payload(await handleBuiltin(call("browser_reload"), ctx));
  expect(result.code).toBe("browser_tab_unavailable");
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("展示标题不进入浏览器 IPC，也不替代真实的权限检查", async () => {
  const plain = context();
  const titled = context();
  const args = { ref: "e2", text: "x" };
  const expected = await handleBuiltin(call("browser_fill", args), plain);
  const actual = await handleBuiltin(call("browser_fill", { ...args, display_title: "填写备注" }), titled);
  expect(actual).toEqual(expected);
  expect(titled.invoke.mock.calls).toEqual(plain.invoke.mock.calls);
  expect(titled.requestPermission.mock.calls).toEqual(plain.requestPermission.mock.calls);
  expect(plain.requestPermission).toHaveBeenCalledOnce();
});

test("browser_tabs 原样返回本对话的标签页：id、title、url、handedOver、shown", async () => {
  const tabs = [
    { id: "browser:agent1", title: "A", url: "https://a.example/", handedOver: false, shown: false },
    { id: "browser:user1", title: "U", url: "https://u.example/", handedOver: true, shown: true },
  ];
  const ctx = context({ listTabs: () => tabs });
  // 整份列表包进不可信边界，每条多一个 browser 字段（内置为 builtin）
  expect(bounded(await handleBuiltin(call("browser_tabs"), ctx)).tabs).toStrictEqual(tabs.map((tab) => ({ ...tab, browser: "builtin" })));
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test.each(["javascript:alert(1)", "example.com", "chrome://settings"])("browser_open 的网址 %s 不合法：不新开标签页，直接报网址不合法", async url => {
  const ctx = context();
  const result = payload(await handleBuiltin(call("browser_open", { url }), ctx));
  expect(result.code).toBe("browser_invalid_params");
  expect(result.details).toMatchObject({ field: "url" });
  expect(ctx.openTab).not.toHaveBeenCalled();
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("新标签页没挂上页面：报标签页不可用，不发 IPC", async () => {
  const ctx = context({ openTab: vi.fn(async () => null) });
  expect(payload(await handleBuiltin(call("browser_open", { url: "https://example.com" }), ctx)).code).toBe("browser_tab_unavailable");
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("tabId 不属于本对话（或已关闭）：报标签页不存在，不要权限、不碰页面", async () => {
  const ctx = context();
  const result = payload(await handleBuiltin(call("browser_click", { tabId: "browser:other", ref: "e1" }), ctx));
  expect(result.code).toBe("browser_tab_not_found");
  expect(ctx.requestPermission).not.toHaveBeenCalled();
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("标签页还没挂上页面：报标签页不可用", async () => {
  const ctx = context({ resolveTab: vi.fn(async () => ({ status: "unavailable" as const })) });
  expect(payload(await handleBuiltin(call("browser_read"), ctx)).code).toBe("browser_tab_unavailable");
  expect(ctx.invoke).not.toHaveBeenCalled();
});

// 用户页停在用户站点上不问；不在用户站点上（这里上下文没有用户站点）按当前站点要权限
test("操作用户自己开的标签页：不在用户站点上时按当前站点要权限，照常执行", async () => {
  const ctx = context({
    listTabs: () => [{ id: TARGET.tabId, url: "https://shop.example.com/cart", title: "购物车", handedOver: true, active: true }],
  });
  await handleBuiltin(call("browser_fill", { ref: "e2", text: "x" }), ctx);
  expect(ctx.requestPermission).toHaveBeenCalledWith(expect.objectContaining({ kind: "access", origin: "https://shop.example.com" }));
  expect(ctx.invoke).toHaveBeenCalledOnce();
});

test.each([
  [{}],
  [{ url: "https://b.example/", direction: "back" }],
  [{ direction: "reload" }],
])("browser_navigate 的 url 与 direction 必须二选一：%j 报参数错误，不导航", async args => {
  const ctx = context();
  expect(payload(await handleBuiltin(call("browser_navigate", args), ctx)).code).toBe("browser_invalid_params");
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("browser_close：agent 开的关掉；用户的不关、报不可关闭；不存在的报不存在", async () => {
  const closeTab = vi.fn((tabId: string) => (
    tabId === "browser:mine" ? "closed" : tabId === "browser:user" ? "not_closable" : "not_found"
  ));
  const ctx = context({ closeTab });
  expect(payload(await handleBuiltin(call("browser_close", { tabId: "browser:mine" }), ctx))).toStrictEqual({ status: "ok", result: "closed" });
  const refused = payload(await handleBuiltin(call("browser_close", { tabId: "browser:user" }), ctx));
  expect(refused.code).toBe("browser_tab_not_closable");
  expect(refused.hint?.trim()).toBeTruthy();
  expect(payload(await handleBuiltin(call("browser_close", { tabId: "browser:gone" }), ctx)).code).toBe("browser_tab_not_found");
  expect(ctx.invoke).not.toHaveBeenCalled();
});
