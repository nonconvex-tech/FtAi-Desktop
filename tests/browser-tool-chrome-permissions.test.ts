import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleBrowserDynamicTool } from "./helpers/browser-tool-harness";
import { i18n } from "./helpers/service-messages";

/**
 * Chrome 后端（工具层）。
 *
 * - 进站规则：打开、按网址跳转、前进后退按目标站点；页面动作按页面实际站点；权限经 `requestPermission` 要；
 * - 拖进分组的页：仍在拖进来时的站点不问，跳到别的站点后按新站点问；
 * - 没有写操作卡、离开卡、弹窗确定卡；`browser_dialog` accept 按站点核对、dismiss 不核对；
 * - 上传：先访问、后上传，动作层有 upload 动作；本机文件不存在报 `browser_file_not_found`；
 * - 被自动审查拒绝时的结果形状。
 */

const NONCE = "0123456789abcdef0123456789abcdef";
const SHOP = "https://shop.example";
const AGENT_TAB = "external:instance-a:42";
const USER_TAB = "external:instance-a:7";
const CONVERSATION = { conversationId: "session", title: "季度复盘" };

type GroupTab = { id: string; title: string; url: string; handedOverOrigin: string | null };

function chrome(options: { group?: GroupTab[]; dialog?: { type: string; message: string } | null; permission?: unknown } = {}) {
  const group: GroupTab[] = options.group ?? [
    { id: AGENT_TAB, title: "FtAi 开的页", url: `${SHOP}/start`, handedOverOrigin: null },
    { id: USER_TAB, title: "用户拖进来的页", url: "https://user.example/inbox", handedOverOrigin: "https://user.example" },
  ];
  const order: string[] = [];
  const act = vi.fn(async (params: Record<string, unknown>) => {
    order.push(`act:${String(params.kind)}`);
    switch (params.kind) {
      case "history_peek": return { ok: true, data: { url: "https://history.example/old", entryId: 3 } };
      case "snapshot": return { ok: true, data: { text: '@e1 [button] "提交"', generation: 1 } };
      case "screenshot": return { ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 800, height: 600, scale: 1 } };
      case "select": return { ok: true, data: { selected: "北京" } };
      case "back": case "forward": case "navigate": case "reload": return { ok: true, data: { url: "https://history.example/old", title: "到达" } };
      default: return { ok: true, data: null };
    }
  });
  const context = {
    locale: "zh-CN",
    nonce: () => NONCE,
    ...CONVERSATION,
    requestApproval: vi.fn(async () => "accept"),
    requestPermission: vi.fn(async (input: { kind: string }) => { order.push(`permission:${input.kind}`); return options.permission ?? { result: "allowed" }; }),
    // isControlCancelled 是必选成员：不处于「已取消」
    isControlCancelled: () => false,
    // isTurnEnded 是必选成员（这一轮是否已经发过 turn_end）：还没收尾
    isTurnEnded: () => false,
    browser: {
      status: vi.fn(async () => ({ ok: true, data: { state: "connected", browser: { name: "Chrome", version: "140", extensionVersion: "0.1.0", instanceId: "instance-a" } } })),
      groupList: vi.fn(async () => ({ ok: true, data: { tabs: group } })),
      openTab: vi.fn(async (params: { url: string }) => { order.push("openTab"); return { ok: true, data: { tabId: "external:instance-a:43", url: params.url, title: "打开的标题" } }; }),
      readTab: vi.fn(async (params: { tabId: string }) => { order.push("readTab"); return { ok: true, data: { tabId: params.tabId, url: `${SHOP}/start`, title: "标题", text: "正文", truncated: false } }; }),
      closeTab: vi.fn(async (params: { tabId: string }) => ({ ok: true, data: { tabId: params.tabId, result: "released" } })),
      act,
      turnEnd: vi.fn(async () => ({ ok: true, data: null })),
    },
  };
  /** 动作层真正执行的动作（去掉查询 history_peek；没有 dialog_state 动作）。 */
  const performed = () => act.mock.calls.map(([params]) => params).filter((params) => !["history_peek"].includes(String(params.kind)));
  return { context, act, order, performed, group };
}

const idleBuiltin = { locale: "zh-CN", nonce: () => NONCE, listTabs: () => [] };

function run(tool: string, args: Record<string, unknown>, context: ReturnType<typeof chrome>["context"]) {
  const pending = (handleBrowserDynamicTool as unknown as (c: unknown, b: unknown) => ReturnType<typeof handleBrowserDynamicTool>)(
    { namespace: "ftai_browser", tool, arguments: { display_title: "动作", ...args } },
    { builtin: idleBuiltin, chrome: context },
  );
  pending.catch(() => {});
  return pending;
}

const text = (response: Awaited<ReturnType<typeof run>>) => (response?.contentItems ?? []).map((item) => (item.type === "inputText" ? item.text : "")).join("\n");
const json = (response: Awaited<ReturnType<typeof run>>) => JSON.parse(text(response));

beforeEach(() => { i18n.global.locale.value = "zh-CN"; });

describe("进站：打开、跳转、前进后退按目标站点（规则不变，改向 requestPermission 要）", () => {
  it("用 Chrome 打开没允许过的站点：先要访问权限（目标站点、完整网址），再打开", async () => {
    const f = chrome();
    const response = await run("browser_open", { url: `${SHOP}/report?id=1`, browser: "chrome" }, f.context);
    expect(response?.success).toBe(true);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/report?id=1` });
    expect(f.order.indexOf("permission:access")).toBeLessThan(f.order.indexOf("openTab"));
    expect(f.context.requestApproval).not.toHaveBeenCalled();
  });

  it("被拒：不打开，模型收到 declined", async () => {
    const f = chrome({ permission: { result: "declined", decision: "decline" } });
    const response = await run("browser_open", { url: `${SHOP}/`, browser: "chrome" }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.context.browser.openTab).not.toHaveBeenCalled();
  });

  it("用 Chrome 打开本机文件：仍报 browser_action_unsupported，不要权限", async () => {
    const f = chrome();
    const response = await run("browser_open", { url: "file:///Users/me/a.html", browser: "chrome" }, f.context);
    expect(json(response).code).toBe("browser_action_unsupported");
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("按网址跳转：按目标站点要权限", async () => {
    const f = chrome();
    await run("browser_navigate", { tabId: AGENT_TAB, url: "https://next.example/a" }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://next.example", url: "https://next.example/a" });
    expect(f.performed()).toEqual([expect.objectContaining({ kind: "navigate", url: "https://next.example/a" })]);
  });

  it("后退：按要去的那条记录的站点要权限，再带着 entryId 跳过去", async () => {
    const f = chrome();
    await run("browser_navigate", { tabId: AGENT_TAB, direction: "back" }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://history.example", url: "https://history.example/old" });
    expect(f.performed()).toEqual([expect.objectContaining({ kind: "back", entryId: 3 })]);
  });
});

describe("页面动作：按页面实际站点要访问权限，没有写操作卡", () => {
  const ACTIONS: [string, Record<string, unknown>, string][] = [
    ["browser_snapshot", {}, "snapshot"],
    ["browser_screenshot", {}, "screenshot"],
    ["browser_click", { ref: "e1" }, "click"],
    ["browser_hover", { ref: "e1" }, "hover"],
    ["browser_fill", { ref: "e2", text: "备注" }, "fill"],
    ["browser_type", { ref: "e2", text: "备注" }, "type"],
    ["browser_select", { ref: "e3", value: "北京" }, "select"],
    ["browser_press", { key: "Enter" }, "press"],
    ["browser_scroll", { deltaY: 100 }, "scroll"],
  ];

  it.each(ACTIONS)("%s（不带 consequence）：要一次访问权限，不弹写操作卡，动作带上 expectedOrigin", async (tool, args, kind) => {
    const f = chrome();
    const response = await run(tool, { tabId: AGENT_TAB, ...args }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/start` });
    expect(f.context.requestApproval).not.toHaveBeenCalled();
    expect(f.performed()).toEqual([expect.objectContaining({ kind, expectedOrigin: SHOP })]);
  });

  it("读取：按页面实际站点要权限，读取时带上 expectedOrigin", async () => {
    const f = chrome();
    await run("browser_read", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/start` });
    expect(f.context.browser.readTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: AGENT_TAB, expectedOrigin: SHOP }));
  });

  it.each(ACTIONS)("%s 被拒：不执行", async (tool, args) => {
    const f = chrome({ permission: { result: "declined", decision: "decline" } });
    const response = await run(tool, { tabId: AGENT_TAB, ...args }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.performed()).toEqual([]);
  });
});

describe("拖进分组的页", () => {
  it("仍在拖进来时的站点：读、点击都不要权限", async () => {
    const f = chrome();
    expect((await run("browser_read", { tabId: USER_TAB }, f.context))?.success).toBe(true);
    expect((await run("browser_click", { tabId: USER_TAB, ref: "e1" }, f.context))?.success).toBe(true);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.context.requestApproval).not.toHaveBeenCalled();
  });

  it("跳到别的站点后：按新站点要权限", async () => {
    const f = chrome({ group: [{ id: USER_TAB, title: "别处", url: "https://elsewhere.example/x", handedOverOrigin: "https://user.example" }] });
    await run("browser_read", { tabId: USER_TAB }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: "https://elsewhere.example", url: "https://elsewhere.example/x" });
  });
});

describe("网页弹窗（browser_dialog）：没有离开卡、没有确定卡", () => {
  it.each(["alert", "confirm", "prompt"])("%s 点确定（不带 consequence）：按页面站点要访问权限，不弹任何卡，直接处理", async (type) => {
    const f = chrome({ dialog: { type, message: "确定？" } });
    const response = await run("browser_dialog", { tabId: AGENT_TAB, action: "accept" }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(f.context.requestApproval).not.toHaveBeenCalled();
    expect(f.context.requestPermission).toHaveBeenCalledExactlyOnceWith({ kind: "access", origin: SHOP, url: `${SHOP}/start` });
    expect(f.performed()).toEqual([expect.objectContaining({ kind: "dialog", dialogAction: "accept" })]);
  });

  it("「离开此网站？」点确定：没有离开卡（确认靠提示词让模型先问用户），只按页面站点核对", async () => {
    const f = chrome({ dialog: { type: "beforeunload", message: "" } });
    const response = await run("browser_dialog", { tabId: AGENT_TAB, action: "accept" }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(f.context.requestApproval).not.toHaveBeenCalled();
    expect(f.performed()).toEqual([expect.objectContaining({ kind: "dialog", dialogAction: "accept" })]);
  });

  // 点确定前不预查 dialog_state：按站点核对后直接下发 dialog 动作
  it.each(["alert", "confirm", "prompt", "beforeunload"])("%s 点确定：动作层只收到一次 dialog，不先查 dialog_state", async (type) => {
    const f = chrome({ dialog: { type, message: type === "beforeunload" ? "" : "确定？" } });
    const response = await run("browser_dialog", { tabId: AGENT_TAB, action: "accept" }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(f.act.mock.calls.map(([params]) => params.kind)).toEqual(["dialog"]);
    expect(f.order).toEqual(["permission:access", "act:dialog"]);
  });

  it.each(["confirm", "beforeunload"])("%s 点取消：不核对站点、不要权限", async (type) => {
    const f = chrome({ dialog: { type, message: "x" } });
    await run("browser_dialog", { tabId: AGENT_TAB, action: "dismiss" }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.context.requestApproval).not.toHaveBeenCalled();
    expect(f.performed()).toEqual([expect.objectContaining({ kind: "dialog", dialogAction: "dismiss" })]);
  });

  it("确定时站点被拒：不处理弹窗，模型收到 declined", async () => {
    const f = chrome({ dialog: { type: "confirm", message: "删除？" }, permission: { result: "declined", decision: "decline" } });
    const response = await run("browser_dialog", { tabId: AGENT_TAB, action: "accept" }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledOnce();
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.performed()).toEqual([]);
  });
});

describe("Chrome 上传：先访问、后上传", () => {
  it("两道都过：动作层收到 upload（元素引用、路径、expectedOrigin），结果 status ok", async () => {
    const f = chrome();
    const paths = ["/Users/me/a.png", "/Users/me/b.pdf"];
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths }, f.context);
    expect(response?.success, text(response)).toBe(true);
    expect(json(response)).toMatchObject({ status: "ok" });
    expect(f.context.requestPermission.mock.calls.map(([input]) => input)).toEqual([
      { kind: "access", origin: SHOP, url: `${SHOP}/start` },
      { kind: "upload", origin: SHOP, url: `${SHOP}/start`, paths },
    ]);
    expect(f.performed()).toEqual([expect.objectContaining({ ...CONVERSATION, tabId: AGENT_TAB, kind: "upload", ref: "e3", paths, expectedOrigin: SHOP })]);
    expect(f.order.indexOf("permission:upload")).toBeLessThan(f.order.indexOf("act:upload"));
  });

  it("拖进分组的页：访问免问，上传照样要上传权限", async () => {
    const f = chrome();
    await run("browser_upload", { tabId: USER_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(f.context.requestPermission.mock.calls.map(([input]) => input.kind)).toEqual(["upload"]);
  });

  it("本机文件不存在：动作层报 file_not_found，模型收到 browser_file_not_found（带提示与路径）", async () => {
    const f = chrome();
    f.act.mockImplementation(async (params: Record<string, unknown>) => (params.kind === "upload"
      ? { ok: false, error: { code: "file_not_found", details: { path: "/tmp/missing.png" } } }
      : { ok: true, data: null }));
    const payload = json(await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/missing.png"] }, f.context));
    expect(payload.code).toBe("browser_file_not_found");
    expect(typeof payload.hint).toBe("string");
    expect(JSON.stringify(payload)).toContain("/tmp/missing.png");
  });

  it("访问被拒：不再要上传权限，不执行", async () => {
    const f = chrome({ permission: { result: "declined", decision: "decline" } });
    await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(f.context.requestPermission).toHaveBeenCalledOnce();
    expect(f.performed()).toEqual([]);
  });

  it("上传被拒：不执行，模型收到 declined", async () => {
    const f = chrome();
    f.context.requestPermission.mockImplementation(async (input: { kind: string }) => (input.kind === "upload" ? { result: "declined", decision: "decline" } : { result: "allowed" }));
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(json(response)).toEqual({ status: "declined", decision: "decline" });
    expect(f.performed()).toEqual([]);
  });

  it.each([
    ["paths 不是数组", { ref: "e3", paths: "/tmp/a.png" }, "paths"],
    ["paths 是空数组", { ref: "e3", paths: [] }, "paths"],
    ["paths 里有非字符串", { ref: "e3", paths: ["/tmp/a.png", 3] }, "paths"],
    ["元素引用不对", { ref: "button", paths: ["/tmp/a.png"] }, "ref"],
  ])("参数不对（%s）：报 browser_invalid_params（field = %s），不要权限、不执行", async (_label, args, field) => {
    const f = chrome();
    const payload = json(await run("browser_upload", { tabId: AGENT_TAB, ...args }, f.context));
    expect(payload.code).toBe("browser_invalid_params");
    expect(payload.details).toMatchObject({ field });
    expect(f.context.requestPermission).not.toHaveBeenCalled();
    expect(f.performed()).toEqual([]);
  });

  it("不再报 browser_action_unsupported", async () => {
    const f = chrome();
    const response = await run("browser_upload", { tabId: AGENT_TAB, ref: "e3", paths: ["/tmp/a.png"] }, f.context);
    expect(text(response)).not.toContain("browser_action_unsupported");
  });
});

describe("不问的工具、结果形状", () => {
  it("列标签页、关标签页：不要权限", async () => {
    const f = chrome();
    f.act.mockResolvedValue({ ok: true, data: { closed: true } });
    await run("browser_tabs", {}, f.context);
    await run("browser_close", { tabId: AGENT_TAB }, f.context);
    expect(f.context.requestPermission).not.toHaveBeenCalled();
  });

  it("被自动审查拒绝：{ status: declined, by: auto_review, reason } 加提示", async () => {
    const f = chrome({ permission: { result: "reviewDenied", reason: "与任务无关" } });
    const payload = json(await run("browser_click", { tabId: AGENT_TAB, ref: "e1" }, f.context));
    expect(payload).toMatchObject({ status: "declined", by: "auto_review", reason: "与任务无关" });
    expect(payload.hint).toMatch(/rephrase/i);
    expect(f.performed()).toEqual([]);
  });
});
