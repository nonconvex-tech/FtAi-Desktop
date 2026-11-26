import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleBrowserDynamicTool } from "./helpers/browser-tool-harness";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { i18n } from "./helpers/service-messages";

/**
 * 内置后端（工具层）。
 *
 * 后端在动手前向上下文的 `requestPermission({ kind, origin, url, paths? })` 要权限，
 * 名单、模式、卡片都在权限入口里（见宿主插件的 apps/rust-host/plugins/browser/tests/permissions.rs），这里只锁后端什么时候要、要什么、
 * 拿到结果后做什么：
 * - 打开、跳转（网址与前进后退）按目标站点；页面动作按当前站点；列、关标签页不问；
 * - `about:blank`、本机文件不问，localhost 照常问；
 * - 内置用户页停在「用户站点」上不问，agent 把它带到别的站点后按新站点问；
 * - 审批后页面跳走：IPC 载荷带上审批时的站点 `expectedOrigin`，主进程报 page_navigated → `browser_page_navigated`；
 * - 没有写操作卡、不要 consequence；上传先访问后上传；`browser_dialog` 仍报不支持；
 * - 被拒、被自动审查拒绝时模型看到的结果。
 *
 * 前进后退要先知道会去到哪一条记录：经 IPC `browserAgentIpc.historyPeek` 查（与 Chrome 的 history_peek 对应）。
 */

const NONCE = "0123456789abcdef0123456789abcdef";
const SHOP = "https://shop.example";
const AGENT_TAB = "browser:agent1";
const USER_TAB = "browser:user1";
const BLANK_TAB = "browser:blank1";
const OPENED = { tabId: "browser:new1", webContentsId: 11 };
const TARGETS: Record<string, { tabId: string; webContentsId: number }> = {
  [AGENT_TAB]: { tabId: AGENT_TAB, webContentsId: 7 },
  [USER_TAB]: { tabId: USER_TAB, webContentsId: 5 },
  [BLANK_TAB]: { tabId: BLANK_TAB, webContentsId: 9 },
};

type Tab = { id: string; title: string; url: string; handedOver: boolean; active: boolean };

function builtin(options: { tabs?: Tab[]; userSite?: Record<string, string | null>; permission?: unknown; history?: unknown } = {}) {
  const order: string[] = [];
  const tabs: Tab[] = options.tabs ?? [
    { id: AGENT_TAB, title: "购物车", url: `${SHOP}/cart`, handedOver: false, active: true },
    { id: USER_TAB, title: "用户的页", url: "https://user.example/inbox", handedOver: true, active: false },
    { id: BLANK_TAB, title: "", url: "about:blank", handedOver: false, active: false },
  ];
  const userSite = options.userSite ?? { [USER_TAB]: "https://user.example" };
  const contractName = (contract: unknown) => Object.entries(browserAgentIpc).find(([, value]) => value === contract)?.[0] ?? "unknown";
  const context = {
    locale: "zh-CN",
    listTabs: vi.fn(() => tabs),
    resolveTab: vi.fn(async (tabId: string) => (TARGETS[tabId] && tabs.some((tab) => tab.id === tabId) ? { status: "ok", target: TARGETS[tabId] } : { status: "not_found" })),
    openTab: vi.fn(async () => { order.push("openTab"); return OPENED; }),
    closeTab: vi.fn(() => "closed"),
    lastUserInteractionAtMs: vi.fn(() => null),
    noteAgentAction: vi.fn(),
    requestApproval: vi.fn(async () => "accept"),
    requestPermission: vi.fn(async (input: { kind: string }) => { order.push(`permission:${input.kind}`); return options.permission ?? { result: "allowed" }; }),
    userSiteOrigin: vi.fn((tabId: string) => userSite[tabId] ?? null),
    invoke: vi.fn(async (contract: unknown, payload: Record<string, unknown>) => {
      const name = contractName(contract);
      order.push(`invoke:${name}`);
      switch (name) {
        case "historyPeek": return options.history ?? { ok: true, data: { url: "https://history.example/old", title: "旧页" } };
        case "navigate": return { ok: true, data: { url: String(payload.url ?? "https://history.example/old"), title: "到达" } };
        case "snapshot": return { ok: true, data: { text: '@e1 [button] "提交"', generation: 1 } };
        case "read": return { ok: true, data: { text: "正文" } };
        case "screenshot": return { ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 800, height: 600, scale: 1 } };
        case "select": return { ok: true, data: { selected: "北京" } };
        default: return { ok: true, data: null };
      }
    }),
    withTabArmedForCapture: vi.fn(async (_tabId: string, run: () => Promise<unknown>) => run()),
    agentCommandTimedOut: vi.fn(() => false),
    markAgentCommandTimedOut: vi.fn(),
    recreateGuest: vi.fn(async () => null),
    nonce: () => NONCE,
    wait: async () => {},
  };
  const sent = (name: string) => context.invoke.mock.calls.filter(([contract]) => contract === (browserAgentIpc as Record<string, unknown>)[name]).map(([, payload]) => payload as Record<string, unknown>);
  return { context, order, sent };
}

function run(tool: string, args: Record<string, unknown>, context: ReturnType<typeof builtin>["context"]) {
  const pending = (handleBrowserDynamicTool as unknown as (c: unknown, b: unknown) => ReturnType<typeof handleBrowserDynamicTool>)(
    { namespace: "ftai_browser", tool, arguments: { display_title: "动作", ...args } },
    { builtin: context, chrome: null },
  );
  pending.catch(() => {});
  return pending;
}

const text = (response: Awaited<ReturnType<typeof run>>) => (response?.contentItems ?? []).map((item) => (item.type === "inputText" ? item.text : "")).join("\n");
const json = (response: Awaited<ReturnType<typeof run>>) => JSON.parse(text(response));

beforeEach(() => { i18n.global.locale.value = "zh-CN"; });

describe("browser_open 复用本对话里停在同一地址的标签", () => {
  const boundaryBody = (response: Awaited<ReturnType<typeof run>>) => {
    const match = /<external_browser-open:[0-9a-f]+>\n([\s\S]*)\n<\/external_browser-open:[0-9a-f]+>/.exec(text(response));
    return match ? JSON.parse(match[1]!) : null;
  };

  it("同一地址（规范化后相同）：交回那个标签并标明 reused，不新开、不要权限、不发命令", async () => {
    const f = builtin();
    const response = await run("browser_open", { url: "HTTPS://shop.example:443/cart" }, f.context);
    expect(response?.success).toBe(true);
    expect(boundaryBody(response)).toEqual({ tabId: AGENT_TAB, url: `${SHOP}/cart`, title: "购物车", reused: true });
    expect(f.context.openTab).not.toHaveBeenCalled();
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.context.invoke).not.toHaveBeenCalled();
  });

  it("用户自己开的页也复用；地址不同（路径、查询不同）照常新开", async () => {
    const f = builtin();
    expect(boundaryBody(await run("browser_open", { url: "https://user.example/inbox" }, f.context))).toMatchObject({ tabId: USER_TAB, reused: true });
    await run("browser_open", { url: `${SHOP}/cart?step=2` }, f.context);
    expect(f.context.openTab).toHaveBeenCalledOnce();
  });
});

describe("打开、跳转：按目标站点要访问权限", () => {
  it("打开没允许过的站点：先要权限（kind access、目标站点、完整网址），再新开标签页", async () => {
    const f = builtin();
    const response = await run("browser_open", { url: "https://new.example/path?q=1" }, f.context);
    expect(response?.success).toBe(true);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://new.example", url: "https://new.example/path?q=1" });
    expect(f.order.indexOf("permission:access")).toBeLessThan(f.order.indexOf("openTab"));
  });

  it("站点卡点「拒绝」：页面没打开，模型收到 { status: declined, decision: decline }", async () => {
    const f = builtin({ permission: { result: "declined", decision: "decline" } });
    const response = await run("browser_open", { url: "https://new.example/" }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.context.openTab).not.toHaveBeenCalled();
    expect(f.context.invoke).not.toHaveBeenCalled();
  });

  it("卡被取消（点停止）：{ status: declined, decision: cancel }，什么都没做", async () => {
    const f = builtin({ permission: { result: "declined", decision: "cancel" } });
    expect(json(await run("browser_open", { url: "https://new.example/" }, f.context))).toEqual({ status: "declined", decision: "cancel" });
    expect(f.context.openTab).not.toHaveBeenCalled();
  });

  it.each([
    ["about:blank", "about:blank"],
    ["本机文件", "file:///Users/me/report.html"],
  ])("打开 %s：不要权限", async (_label, url) => {
    const f = builtin();
    await run("browser_open", { url }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    ["http://localhost:5173/app", "http://localhost:5173"],
    ["http://127.0.0.1:8080/", "http://127.0.0.1:8080"],
  ])("打开本机服务 %s：照常按站点要权限", async (url, origin) => {
    const f = builtin();
    await run("browser_open", { url }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin, url });
  });

  it("按网址跳转：按目标站点要权限；拒绝了就不发导航命令", async () => {
    const f = builtin({ permission: { result: "declined", decision: "decline" } });
    const response = await run("browser_navigate", { tabId: AGENT_TAB, url: "https://next.example/a" }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://next.example", url: "https://next.example/a" });
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.sent("navigate")).toEqual([]);
  });

  it("按网址跳转（允许）：导航命令照发", async () => {
    const f = builtin();
    await run("browser_navigate", { tabId: AGENT_TAB, url: "https://next.example/a" }, f.context);
    expect(f.sent("navigate")).toEqual([expect.objectContaining({ ...TARGETS[AGENT_TAB], action: "open", url: "https://next.example/a" })]);
  });

  it.each(["back", "forward"] as const)("%s：先查会去到哪一条记录，再按那条记录的站点要权限，最后才导航", async (direction) => {
    const f = builtin();
    await run("browser_navigate", { tabId: AGENT_TAB, direction }, f.context);
    expect(f.sent("historyPeek")).toEqual([expect.objectContaining({ ...TARGETS[AGENT_TAB], direction })]);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://history.example", url: "https://history.example/old" });
    expect(f.order).toEqual(expect.arrayContaining(["invoke:historyPeek", "permission:access", "invoke:navigate"]));
    expect(f.order.indexOf("permission:access")).toBeLessThan(f.order.lastIndexOf("invoke:navigate"));
    // 审批的是哪一条记录，就只许跳到那个站点：站点随命令下发，主进程跳之前再比一次
    expect(f.sent("navigate")).toEqual([expect.objectContaining({ action: direction, expectedOrigin: "https://history.example" })]);
  });

  it("后退的目标被拒：不导航", async () => {
    const f = builtin({ permission: { result: "declined", decision: "decline" } });
    await run("browser_navigate", { tabId: AGENT_TAB, direction: "back" }, f.context);
    expect(f.sent("navigate")).toEqual([]);
  });

  it("后退的目标没有站点（about:blank）：查过记录后不要权限，照常后退", async () => {
    const f = builtin({ history: { ok: true, data: { url: "about:blank", title: "" } } });
    await run("browser_navigate", { tabId: AGENT_TAB, direction: "back" }, f.context);
    expect(f.sent("historyPeek")).toHaveLength(1);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.sent("navigate")).toEqual([expect.objectContaining({ action: "back" })]);
  });

  it("没有可后退的记录：报 browser_no_history，不要权限、不导航", async () => {
    const f = builtin({ history: { ok: false, error: { code: "browser_agent_no_history" } } });
    const response = await run("browser_navigate", { tabId: AGENT_TAB, direction: "back" }, f.context);
    expect(json(response).code).toBe("browser_no_history");
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.sent("navigate")).toEqual([]);
  });
});

describe("页面动作：按页面当前所在的站点要权限，站点随命令下发", () => {
  const PAGE_TOOLS: [string, Record<string, unknown>, string][] = [
    ["browser_read", {}, "read"],
    ["browser_snapshot", {}, "snapshot"],
    ["browser_screenshot", {}, "screenshot"],
    ["browser_click", { ref: "e1" }, "click"],
    ["browser_hover", { ref: "e1" }, "hover"],
    ["browser_fill", { ref: "e2", text: "备注" }, "fill"],
    ["browser_type", { ref: "e2", text: "备注" }, "type"],
    ["browser_select", { ref: "e3", value: "北京" }, "select"],
    ["browser_press", { key: "Enter" }, "press"],
    ["browser_scroll", { deltaY: 100 }, "scroll"],
    ["browser_wait", { until: "load" }, "wait"],
  ];

  it.each(PAGE_TOOLS)("%s（不带 consequence）：要一次访问权限（当前站点、页面网址），命令带上 expectedOrigin", async (tool, args, ipc) => {
    const f = builtin();
    const response = await run(tool, { tabId: AGENT_TAB, ...args }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/cart` });
    expect(f.sent(ipc)).toEqual([expect.objectContaining({ ...TARGETS[AGENT_TAB], expectedOrigin: SHOP })]);
    expect(f.order.indexOf("permission:access")).toBeLessThan(f.order.indexOf(`invoke:${ipc}`));
  });

  it("重新加载：同样按当前站点要权限", async () => {
    const f = builtin();
    await run("browser_reload", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/cart` });
  });

  it.each(PAGE_TOOLS)("%s 被拒：不发命令，模型收到 declined", async (tool, args, ipc) => {
    const f = builtin({ permission: { result: "declined", decision: "decline" } });
    const response = await run(tool, { tabId: AGENT_TAB, ...args }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.sent(ipc)).toEqual([]);
  });

  it("没有写操作卡：点击、填写、按键都照常执行，不再调 requestApproval", async () => {
    const f = builtin();
    await run("browser_click", { tabId: AGENT_TAB, ref: "e1" }, f.context);
    await run("browser_fill", { tabId: AGENT_TAB, ref: "e2", text: "x" }, f.context);
    await run("browser_press", { tabId: AGENT_TAB, key: "Enter" }, f.context);
    expect(f.context.requestApproval).not.toHaveBeenCalled();
    expect([f.sent("click").length, f.sent("fill").length, f.sent("press").length]).toEqual([1, 1, 1]);
  });

  it("页面在 about:blank：页面动作不要权限", async () => {
    const f = builtin();
    const response = await run("browser_snapshot", { tabId: BLANK_TAB }, f.context);
    expect(response?.success).toBe(true);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("页面在本机文件：页面动作不要权限", async () => {
    const f = builtin({ tabs: [{ id: AGENT_TAB, title: "报告", url: "file:///Users/me/report.html", handedOver: false, active: true }] });
    await run("browser_read", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("页面在 localhost：照常按站点要权限", async () => {
    const f = builtin({ tabs: [{ id: AGENT_TAB, title: "本机", url: "http://localhost:3000/dash", handedOver: false, active: true }] });
    await run("browser_read", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "http://localhost:3000", url: "http://localhost:3000/dash" });
  });

  it("审批之后页面跳走了：主进程报 page_navigated，模型收到 browser_page_navigated（带提示）", async () => {
    const f = builtin();
    f.context.invoke.mockImplementation(async (contract: unknown) => (contract === browserAgentIpc.click
      ? { ok: false, error: { code: "browser_agent_page_navigated" } }
      : { ok: true, data: null }));
    const response = await run("browser_click", { tabId: AGENT_TAB, ref: "e1" }, f.context);
    const payload = json(response);
    expect(response?.success).toBe(false);
    expect(payload.code).toBe("browser_page_navigated");
    expect(typeof payload.hint).toBe("string");
  });
});

describe("内置用户页的「用户站点」", () => {
  it("用户自己开的页、停在用户站点上：读、点击都不要权限", async () => {
    const f = builtin();
    await run("browser_read", { tabId: USER_TAB }, f.context);
    await run("browser_click", { tabId: USER_TAB, ref: "e1" }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.context.userSiteOrigin).toHaveBeenCalledWith(USER_TAB);
  });

  it("用户页被 agent 带到别的站点（当前站点不是用户站点）：按新站点要权限", async () => {
    const f = builtin({ tabs: [{ id: USER_TAB, title: "别处", url: "https://elsewhere.example/x", handedOver: true, active: true }] });
    await run("browser_read", { tabId: USER_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://elsewhere.example", url: "https://elsewhere.example/x" });
  });

  it("用户站点只对用户页有效：agent 开的页即使上下文报了同一站点也照样要权限", async () => {
    const f = builtin({ userSite: { [AGENT_TAB]: SHOP } });
    await run("browser_read", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledOnce();
  });

  it("用户站点比较按规范化后的站点：用户站点 https://USER.example:443 与页面 https://user.example/inbox 是同一站点", async () => {
    const f = builtin({ userSite: { [USER_TAB]: "https://USER.example:443" } });
    await run("browser_read", { tabId: USER_TAB }, f.context);
    expect(f.context.userSiteOrigin).toHaveBeenCalledWith(USER_TAB);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("用户页在用户站点上不问，但上传另按站点要上传权限（只免访问类）", async () => {
    const f = builtin();
    await run("browser_upload", { tabId: USER_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(f.context.requestPermission.mock.calls.map(([input]) => input.kind)).toEqual(["upload"]);
  });
});

describe("上传：先过访问、再过上传", () => {
  it("两道都过：先要访问，再要上传（带这次的文件路径），最后发上传命令", async () => {
    const f = builtin();
    const paths = ["/Users/me/a.png", "/Users/me/b.pdf"];
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths }, f.context);
    expect(response?.success).toBe(true);
    expect(f.context.requestPermission.mock.calls.map(([input]) => input)).toEqual([
      { kind: "access", origin: SHOP, url: `${SHOP}/cart` },
      { kind: "upload", origin: SHOP, url: `${SHOP}/cart`, paths },
    ]);
    expect(f.order.slice(-1)).toEqual(["invoke:upload"]);
    expect(f.sent("upload")).toEqual([expect.objectContaining({ ref: "e3", paths, expectedOrigin: SHOP })]);
  });

  it("访问被拒：不再要上传权限，也不发命令", async () => {
    const f = builtin({ permission: { result: "declined", decision: "decline" } });
    await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledOnce();
    expect(f.sent("upload")).toEqual([]);
  });

  it("上传被拒：不发上传命令，模型收到 declined", async () => {
    const f = builtin();
    f.context.requestPermission.mockImplementation(async (input: { kind: string }) => (input.kind === "upload" ? { result: "declined", decision: "decline" } : { result: "allowed" }));
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.sent("upload")).toEqual([]);
  });

  it("上传参数不对（paths 不是数组）：报参数不合法，不要任何权限", async () => {
    const f = builtin();
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: "/tmp/a.png" }, f.context);
    expect(json(response).code).toBe("browser_invalid_params");
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });
});

describe("不问的工具与仍不支持的工具", () => {
  it("列标签页、关 agent 自己开的标签页：不要权限", async () => {
    const f = builtin();
    await run("browser_tabs", {}, f.context);
    await run("browser_close", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("内置上的 browser_dialog 仍报 browser_action_unsupported，不要权限", async () => {
    const f = builtin();
    const response = await (handleBrowserDynamicTool as unknown as (c: unknown, b: unknown) => ReturnType<typeof handleBrowserDynamicTool>)(
      { namespace: "ftai_browser", tool: "browser_dialog", arguments: { tabId: AGENT_TAB, action: "accept" } },
      { builtin: f.context, chrome: { locale: "zh-CN", nonce: () => NONCE } },
    );
    expect(json(response).code).toBe("browser_action_unsupported");
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });
});

describe("被自动审查拒绝时模型看到的结果", () => {
  it("{ status: declined, by: auto_review, reason }，reason 是审查模型原话、不包不可信边界；附提示：不要换个说法再要，换思路或问用户", async () => {
    const reason = "这个站点与用户的任务无关。";
    const f = builtin({ permission: { result: "reviewDenied", reason } });
    const response = await run("browser_open", { url: "https://new.example/" }, f.context);
    const payload = json(response);
    expect(payload).toMatchObject({ status: "declined", by: "auto_review", reason });
    expect(String(payload.reason)).not.toContain("<external_browser");
    expect(payload.hint).toMatch(/rephrase/i);
    expect(payload.hint).toMatch(/different approach/i);
    expect(payload.hint).toMatch(/ask the user/i);
    expect(f.context.openTab).not.toHaveBeenCalled();
  });

  it("英文：提示没有中文，提到 user", async () => {
    const f = builtin({ permission: { result: "reviewDenied", reason: "Not related to the task." } });
    f.context.locale = "en-US";
    const payload = json(await run("browser_read", { tabId: AGENT_TAB }, f.context));
    expect(payload).toMatchObject({ status: "declined", by: "auto_review", reason: "Not related to the task." });
    expect(typeof payload.hint).toBe("string");
    expect(payload.hint).not.toMatch(/[一-鿿]/);
    expect(payload.hint).toMatch(/user/i);
  });
});
