import { test, expect, vi } from "vitest";
import { handleBrowserDynamicTool } from "./helpers/browser-tool-harness";
import type { BrowserToolContext } from "@/services/browser-tool.service";
import { BROWSER_AGENT_TOOL_NAMESPACE } from "@shared/browser/agent/browser-agent-contract";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { NONCE, expectOnlyInsideBoundary, firstText, unwrapBoundary } from "./helpers/browser-tool-fixtures";

const TARGET = { tabId: "browser:a1b2c3", webContentsId: 7 };
const NEW_GUEST_ID = 8;
const NAVIGATE = browserAgentIpc.navigate;
const WAIT = browserAgentIpc.wait;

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

test("错误结果带 hint 与主进程给的 details，模型据此知道下一步", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({
      ok: false,
      error: { code: "browser_agent_element_occluded", details: { blockedBy: "dialog: 确认删除" } },
    })),
  });
  const response = await handleBuiltin(call("browser_click", { ref: "@e1" }), ctx);
  const result = payload(response);
  expect(result.status).toBe("error");
  expect(result.code).toBe("browser_element_occluded");
  // 遮挡者的描述来自网页，包进不可信边界
  expectOnlyInsideBoundary(response, "dialog: 确认删除");
  expect(typeof result.hint).toBe("string");
  expect(result.hint).toContain("Escape");
});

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

// 交互工具没有 consequence 参数
test("交互工具不再要求 consequence：不带也照常执行", async () => {
  const ctx = context();
  const response = await handleBuiltin(call("browser_click", { ref: "e1" }), ctx);
  expect(response?.success).toBe(true);
  expect(ctx.invoke).toHaveBeenCalledOnce();
});

test("写操作发 IPC 前登记 Agent 动作，只读操作不登记", async () => {
  const ctx = context();
  await handleBuiltin(call("browser_click", { ref: "e1" }), ctx);
  expect(ctx.noteAgentAction).toHaveBeenCalledWith(TARGET.tabId);
  ctx.noteAgentAction.mockClear();
  await handleBuiltin(call("browser_snapshot"), ctx);
  await handleBuiltin(call("browser_scroll", { deltaY: 100 }), ctx);
  expect(ctx.noteAgentAction).not.toHaveBeenCalled();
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

test("新工具的参数原样进入 IPC payload，省略的可选参数不补默认值", async () => {
  const ctx = context();
  await handleBuiltin(call("browser_click", { ref: "e1", button: "right" }), ctx);
  await handleBuiltin(call("browser_select", { ref: "e2", value: "北京" }), ctx);
  await handleBuiltin(call("browser_upload", { ref: "e3", paths: ["/tmp/a.png"] }), ctx);
  await handleBuiltin(call("browser_press", { key: "Enter", modifiers: ["shift"] }), ctx);
  const payloads = ctx.invoke.mock.calls.map((entry) => entry[1]);
  // 页面动作另带审批时的站点 expectedOrigin（主进程执行前核对）
  const expectedOrigin = "https://shop.example.com";
  expect(payloads).toStrictEqual([
    { ...TARGET, ref: "e1", button: "right", expectedOrigin },
    { ...TARGET, ref: "e2", value: "北京", expectedOrigin },
    { ...TARGET, ref: "e3", paths: ["/tmp/a.png"], expectedOrigin },
    { ...TARGET, key: "Enter", modifiers: ["shift"], expectedOrigin },
  ]);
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

test("命令超时：带提示与卡住的命令交给模型，并把标签记为上次超时", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({
      ok: false,
      error: {
        code: "browser_agent_command_timeout",
        details: { method: "DOM.getBoxModel", timeoutMs: 20_000 },
      },
    })),
  });
  const result = payload(await handleBuiltin(call("browser_click", { ref: "e1" }), ctx));
  expect(result.code).toBe("browser_command_timeout");
  expect(result.details).toStrictEqual({ method: "DOM.getBoxModel", timeoutMs: 20_000 });
  expect(result.hint).toContain("browser_snapshot");
  expect(result.hint).toContain("browser_reload");
  expect(ctx.markAgentCommandTimedOut).toHaveBeenCalledWith(TARGET.tabId, true);
});

test("命令成功后清掉「上次超时」", async () => {
  const ctx = context({ invoke: vi.fn(async () => ({ ok: true, data: { text: "", generation: 1 } })) });
  await handleBuiltin(call("browser_snapshot"), ctx);
  expect(ctx.markAgentCommandTimedOut).toHaveBeenCalledWith(TARGET.tabId, false);
});

test("页面进程不可用的提示引导模型重新加载", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: false, error: { code: "browser_agent_guest_unavailable" } })),
  });
  const result = payload(await handleBuiltin(call("browser_read"), ctx));
  expect(result.code).toBe("browser_page_crashed");
  expect(result.hint).toContain("browser_reload");
});

test("重新加载：不要求 consequence、不弹写操作卡，普通情况交给主进程刷新", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: true, data: { url: "https://shop.example.com/cart", title: "购物车" } })),
  });
  const result = bounded(await handleBuiltin(call("browser_reload"), ctx));
  expect(result).toStrictEqual({ url: "https://shop.example.com/cart", title: "购物车" });
  expect(ctx.invoke).toHaveBeenCalledWith(NAVIGATE, expect.objectContaining({ ...TARGET, action: "reload" }));
  expect(ctx.requestApproval).not.toHaveBeenCalled();
  expect(ctx.recreateGuest).not.toHaveBeenCalled();
  expect(ctx.noteAgentAction).toHaveBeenCalledWith(TARGET.tabId);
});

test("上次命令超时：重新加载直接重建页面进程，等加载停下后返回标签上的地址与标题", async () => {
  const ctx = context({
    agentCommandTimedOut: () => true,
    invoke: vi.fn(async () => ({ ok: true, data: null })),
  });
  const result = bounded(await handleBuiltin(call("browser_reload"), ctx));
  expect(ctx.recreateGuest).toHaveBeenCalledWith(TARGET.tabId, TARGET.webContentsId);
  expect(ctx.invoke.mock.calls).toStrictEqual([
    [WAIT, { tabId: TARGET.tabId, webContentsId: NEW_GUEST_ID, until: "load" }],
  ]);
  expect(result).toStrictEqual({ url: "https://shop.example.com/cart", title: "购物车" });
  expect(ctx.markAgentCommandTimedOut).toHaveBeenCalledWith(TARGET.tabId, false);
});

test("主进程说页面进程不可用（停在错误页）：重新加载改走重建", async () => {
  const invoke = vi.fn(async (contract: unknown) => (
    contract === NAVIGATE
      ? { ok: false, error: { code: "browser_agent_guest_unavailable" } }
      : { ok: true, data: null }
  ));
  const ctx = context({ invoke });
  const response = await handleBuiltin(call("browser_reload"), ctx);
  expect(invoke.mock.calls.map(([contract]) => contract)).toStrictEqual([NAVIGATE, WAIT]);
  expect(ctx.recreateGuest).toHaveBeenCalledWith(TARGET.tabId, TARGET.webContentsId);
  expect(response?.success).toBe(true);
  expect(bounded(response)).toStrictEqual({ url: "https://shop.example.com/cart", title: "购物车" });
});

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

// 两边都不再给用户让路：用户刚操作过也照常重新加载。这条锁「上次命令超时的标签重新加载会重建页面进程」；
// 不让路本身由 browser-agent-no-yield 锁
test("重新加载照常执行：上次命令超时的标签照常重建页面进程，不报 browser_user_busy", async () => {
  const ctx = context({
    agentCommandTimedOut: () => true,
  } as never);
  // 成功时结果是包在不可信边界里的页面信息，不是 JSON，不能 payload() 解析；改为看调用成功、全文不含 browser_user_busy
  const response = await handleBuiltin(call("browser_reload"), ctx);
  expect(response?.success).toBe(true);
  const text = (response?.contentItems ?? []).map(item => item.type === "inputText" ? item.text : "").join("\n");
  expect(text).not.toContain("browser_user_busy");
  expect(ctx.recreateGuest).toHaveBeenCalled();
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

/**
 * 截图要求 Guest 落在视口里，而非活动标签是靠移出视口保活的。
 * 所以截图这一条命令必须在「临时露出」的窗口内发出，别的命令不受影响——
 * 读页面、点击走的是调试通道，跟合成表面没关系。
 */
test("截图：先把标签临时留进视口，发完请求立刻复位", async () => {
  const order: string[] = [];
  const ctx = context({
    invoke: vi.fn(async () => {
      order.push("发起截图");
      return { ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 800, height: 600, scale: 1 } };
    }),
    withTabArmedForCapture: vi.fn(async (tabId: string, run: () => Promise<unknown>) => {
      order.push(`露出 ${tabId}`);
      try {
        return await run();
      } finally {
        order.push("复位");
      }
    }),
  });

  const result = await handleBuiltin(call("browser_screenshot"), ctx);

  expect(result?.success).toBe(true);
  expect(order).toStrictEqual([`露出 ${TARGET.tabId}`, "发起截图", "复位"]);
});

test("截图失败也要复位，不能把标签留在视口里", async () => {
  const order: string[] = [];
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: false, error: { code: "browser_agent_command_timeout" } })),
    withTabArmedForCapture: vi.fn(async (_tabId: string, run: () => Promise<unknown>) => {
      try {
        return await run();
      } finally {
        order.push("复位");
      }
    }),
  });

  await handleBuiltin(call("browser_screenshot"), ctx);

  expect(order).toStrictEqual(["复位"]);
});

test("读页面不碰标签位置：它走调试通道，与合成表面无关", async () => {
  const ctx = context({
    invoke: vi.fn(async () => ({ ok: true, data: { text: "页面正文" } })),
  });

  await handleBuiltin(call("browser_read"), ctx);

  expect(ctx.withTabArmedForCapture).not.toHaveBeenCalled();
});

// —— 对话容器模型，按 tabId 寻址 ——

test("browser_tabs 原样返回本对话的标签页：id、title、url、handedOver、active", async () => {
  const tabs = [
    { id: "browser:agent1", title: "A", url: "https://a.example/", handedOver: false, active: false },
    { id: "browser:user1", title: "U", url: "https://u.example/", handedOver: true, active: true },
  ];
  const ctx = context({ listTabs: () => tabs });
  // 整份列表包进不可信边界，每条多一个 browser 字段（内置为 builtin）
  expect(bounded(await handleBuiltin(call("browser_tabs"), ctx)).tabs).toStrictEqual(tabs.map((tab) => ({ ...tab, browser: "builtin" })));
  expect(ctx.invoke).not.toHaveBeenCalled();
});

test("browser_open 每次都新开一个标签页，在新标签页里打开网址，返回它的 tabId", async () => {
  const targets = [{ tabId: "browser:new1", webContentsId: 11 }, { tabId: "browser:new2", webContentsId: 12 }];
  const ctx = context({
    openTab: vi.fn(async () => targets.shift()!),
    invoke: vi.fn(async () => ({ ok: true, data: { url: "https://example.com/", title: "Example", httpStatus: 200 } })),
  });
  const first = bounded(await handleBuiltin(call("browser_open", { url: "https://example.com" }), ctx));
  const second = bounded(await handleBuiltin(call("browser_open", { url: "https://example.com" }), ctx));
  expect(ctx.openTab).toHaveBeenCalledTimes(2);
  expect(first.tabId).toBe("browser:new1");
  expect(second.tabId).toBe("browser:new2");
  expect(ctx.invoke.mock.calls).toStrictEqual([
    [NAVIGATE, { tabId: "browser:new1", webContentsId: 11, action: "open", url: "https://example.com" }],
    [NAVIGATE, { tabId: "browser:new2", webContentsId: 12, action: "open", url: "https://example.com" }],
  ]);
  expect(ctx.resolveTab).not.toHaveBeenCalled();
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

test.each(["browser_read", "browser_snapshot", "browser_reload", "browser_navigate", "browser_close"])("%s 缺少 tabId：报标签页不存在并提示先 browser_tabs，不碰页面", async tool => {
  const ctx = context();
  const result = payload(await handleBuiltin({ namespace: BROWSER_AGENT_TOOL_NAMESPACE, tool, arguments: { url: "https://b.example/" } }, ctx));
  expect(result.code).toBe("browser_tab_not_found");
  expect(result.hint).toContain("browser_tabs");
  expect(ctx.invoke).not.toHaveBeenCalled();
  expect(ctx.closeTab).not.toHaveBeenCalled();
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

test("browser_navigate：给 url 在指定标签页打开新网址，给 direction 后退或前进", async () => {
  const ctx = context({ invoke: vi.fn(async () => ({ ok: true, data: { url: "https://b.example/", title: "B" } })) });
  const result = bounded(await handleBuiltin(call("browser_navigate", { url: "https://b.example/" }), ctx));
  await handleBuiltin(call("browser_navigate", { direction: "back" }), ctx);
  await handleBuiltin(call("browser_navigate", { direction: "forward" }), ctx);
  expect(result).toStrictEqual({ url: "https://b.example/", title: "B" });
  // 前进后退先查会去到哪一条记录（historyPeek）并按那条记录的站点要权限，导航命令另带那个站点；这里只锁导航命令
  expect(ctx.invoke.mock.calls.filter(([contract]) => contract === NAVIGATE).map(([, payload]) => payload)).toEqual([
    { ...TARGET, action: "open", url: "https://b.example/" },
    expect.objectContaining({ ...TARGET, action: "back" }),
    expect.objectContaining({ ...TARGET, action: "forward" }),
  ]);
  expect(ctx.requestApproval).not.toHaveBeenCalled();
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

test.each(["browser_mark_for_user", "browser_back", "browser_forward"])("旧工具 %s 已删除：报未知工具，不碰页面", async tool => {
  const ctx = context();
  expect(payload(await handleBuiltin(call(tool), ctx)).code).toBe("browser_unknown_tool");
  expect(ctx.invoke).not.toHaveBeenCalled();
  expect(ctx.closeTab).not.toHaveBeenCalled();
});
