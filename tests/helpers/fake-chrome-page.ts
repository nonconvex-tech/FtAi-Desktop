import { vi } from "vitest";

/**
 * FtAi 动作层测试用的「一个 Chrome 页面」：
 * 站在调试通道（FtAi 的 debuggerSend / subscribeDebugger）这一侧，模拟页面对调试命令的反应。
 * 响应格式取自内置浏览器控制器实际消费的 CDP 返回，页面事件按订阅者收到的形状推送。
 */
export interface FakeAxNode { backend: number; role: string; name: string; box?: [number, number, number, number] }
export interface SentCommand { conversationId: string; title: string; tabId: string; method: string; params?: Record<string, unknown> }
export type DebuggerNotification =
  | { kind: "event"; tabId: string; method: string; params: unknown }
  | { kind: "detached"; tabId: string; reason: string }
  | { kind: "opened"; conversationId: string; tabId: string; openerTabId: string; url: string };

export const PAGE_TAB = "external:instance-a:42";

export function createFakePage(options: { tabId?: string; url?: string; viewport?: { width: number; height: number } } = {}) {
  const tabId = options.tabId ?? PAGE_TAB;
  const state = {
    url: options.url ?? "https://a.example/",
    viewport: options.viewport ?? { width: 800, height: 600 },
    nodes: [
      { backend: 8, role: "button", name: "提交", box: [100, 200, 180, 240] },
      { backend: 9, role: "textbox", name: "邮箱", box: [100, 100, 300, 130] },
    ] as FakeAxNode[],
    history: { currentIndex: 1, entries: [
      { id: 11, url: "https://a.example/one", title: "第一页" },
      { id: 12, url: "https://a.example/", title: "第二页" },
      { id: 13, url: "https://a.example/three", title: "第三页" },
    ] },
    /** 命中点上的元素（遮挡检测）；默认就是目标自己。 */
    hitOverride: null as number | null,
    /** Page.navigate 返回的 errorText。 */
    navigateError: "" as string,
    /** 点击（mouseReleased）时触发的页面反应。 */
    onMouseReleased: null as null | (() => void),
    /** 页面开着未保存内容：导航时弹 beforeunload。 */
    beforeUnload: false,
    screenshot: "AAAA",
    /** 原生下拉的页面事实：ok 选中 / not-select 不是下拉 / not-found 没有这一项。 */
    select: { kind: "ok", selected: "北京" } as { kind: "ok"; selected: string } | { kind: "not-select" } | { kind: "not-found"; options: string[] },
    /** 页面上目标文字是否已经出现（等文字出现用）。 */
    textPresent: false,
    /** 页面有未保存内容；Page.close 之后是否在等「离开此网站？」的选择。 */
    unsaved: false,
    pendingClose: false,
  };
  const sent: SentCommand[] = [];
  const listeners = new Set<(event: DebuggerNotification) => void>();
  /** 按方法名覆盖默认响应；返回 undefined 表示继续用默认。 */
  const overrides = new Map<string, (params: Record<string, unknown> | undefined) => unknown>();
  const hung = new Set<string>();

  const emit = (event: DebuggerNotification) => { for (const listener of [...listeners]) listener(event); };
  const emitEvent = (method: string, params: unknown, tab = tabId) => emit({ kind: "event", tabId: tab, method, params });
  const navigateTo = (url: string, delayMs = 20) => {
    state.url = url;
    emitEvent("Page.frameNavigated", { frame: { id: "main", url } });
    setTimeout(() => emitEvent("Page.loadEventFired", { timestamp: Date.now() }), delayMs);
  };
  const boxOf = (backend: number) => state.nodes.find(node => node.backend === backend)?.box;
  const historyEntry = (index: number) => state.history.entries[index];

  const defaults: Record<string, (params: Record<string, unknown> | undefined) => unknown> = {
    "Accessibility.enable": () => ({}),
    "Accessibility.getFullAXTree": () => ({ nodes: state.nodes.map((node, index) => ({
      nodeId: String(index + 1), backendDOMNodeId: node.backend, ignored: false,
      role: { type: "role", value: node.role }, name: { type: "computedString", value: node.name },
    })) }),
    "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main", url: state.url } } }),
    "Page.getLayoutMetrics": () => ({
      cssVisualViewport: { clientWidth: state.viewport.width, clientHeight: state.viewport.height },
      cssLayoutViewport: { clientWidth: state.viewport.width, clientHeight: state.viewport.height },
      layoutViewport: { clientWidth: state.viewport.width, clientHeight: state.viewport.height },
    }),
    "DOM.scrollIntoViewIfNeeded": () => ({}),
    "DOM.getBoxModel": params => {
      const box = boxOf(Number(params?.backendNodeId));
      if (!box) throw new Error("Could not find node with given id");
      const [x1, y1, x2, y2] = box;
      return { model: { content: [x1, y1, x2, y1, x2, y2, x1, y2] } };
    },
    "DOM.getNodeForLocation": params => {
      if (state.hitOverride !== null) return { backendNodeId: state.hitOverride };
      const x = Number(params?.x); const y = Number(params?.y);
      const hit = state.nodes.find(node => node.box && x >= node.box[0] && x <= node.box[2] && y >= node.box[1] && y <= node.box[3]);
      return { backendNodeId: hit?.backend ?? -1 };
    },
    // 遮挡检测的辅助查询：命中的不是目标时，页面事实是「它不是目标的后代」
    "DOM.resolveNode": params => ({ object: { objectId: `obj-${String(params?.backendNodeId)}` } }),
    // 页面里调函数：下拉选择（含 HTMLSelectElement）、遮挡检测的「是否包含」与「描述遮挡者」
    "Runtime.callFunctionOn": params => {
      const declaration = String(params?.functionDeclaration);
      if (declaration.includes("HTMLSelectElement")) return { result: { value: state.select } };
      return { result: { value: declaration.includes("contains") ? false : "dialog: 同意条款" } };
    },
    // 等文字：页面里查 innerText；其他求值返回 undefined
    "Runtime.evaluate": params => {
      const expression = String(params?.expression);
      if (expression.includes("innerText")) return { result: { value: state.textPresent } };
      if (expression.includes("location.origin")) return { result: { value: new URL(state.url).origin } };
      if (expression.includes("location")) return { result: { value: state.url } };
      return { result: { value: undefined } };
    },
    "Input.dispatchMouseEvent": params => { if (params?.type === "mouseReleased") state.onMouseReleased?.(); return {}; },
    "Input.dispatchKeyEvent": () => ({}),
    "Input.insertText": () => ({}),
    "Page.captureScreenshot": () => ({ data: state.screenshot }),
    // 当前那一条记录的地址永远等于页面此刻的地址（动作前核对页面实际站点，不论实现从哪里读）
    "Page.getNavigationHistory": () => ({ currentIndex: state.history.currentIndex, entries: state.history.entries.map((entry, index) => (index === state.history.currentIndex ? { ...entry, url: state.url } : { ...entry })) }),
    "Page.navigateToHistoryEntry": params => {
      const index = state.history.entries.findIndex(entry => entry.id === params?.entryId);
      if (index < 0) throw new Error("No entry with passed id");
      state.history.currentIndex = index;
      navigateTo(historyEntry(index).url);
      return {};
    },
    "Page.navigate": params => {
      if (state.beforeUnload) { emitEvent("Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: state.url }); return {}; }
      if (state.navigateError) return { errorText: state.navigateError };
      const url = String(params?.url);
      state.history.entries.splice(state.history.currentIndex + 1, Infinity, { id: 100 + state.history.entries.length, url, title: "新页面" });
      state.history.currentIndex = state.history.entries.length - 1;
      navigateTo(url);
      return { frameId: "main" };
    },
    "Page.reload": () => { navigateTo(state.url); return {}; },
    // Page.close——没有未保存内容 → 页面关掉（扩展随后转发 detached / target_closed）；有 → 弹 beforeunload，页面保留
    "Page.close": () => {
      if (state.unsaved) {
        state.pendingClose = true;
        emitEvent("Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: state.url });
      } else setTimeout(() => emit({ kind: "detached", tabId, reason: "target_closed" }), 0);
      return {};
    },
    "Page.handleJavaScriptDialog": params => {
      if (state.pendingClose) {
        state.pendingClose = false;
        if (params?.accept === true) setTimeout(() => emit({ kind: "detached", tabId, reason: "target_closed" }), 0);
        else emitEvent("Page.javascriptDialogClosed", { result: false, userInput: "" });
      }
      return {};
    },
  };

  const channel = {
    debuggerSend: vi.fn(async (params: SentCommand) => {
      sent.push(params);
      if (hung.has(params.method)) return await new Promise<never>(() => {});
      const handler = overrides.get(params.method) ?? defaults[params.method];
      return handler ? handler(params.params) : {};
    }),
    subscribeDebugger: vi.fn((listener: (event: DebuggerNotification) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
  };
  return {
    tabId, state, sent, channel, emit, emitEvent, navigateTo, overrides,
    hang: (method: string) => { hung.add(method); },
    methods: () => sent.map(item => item.method),
    commands: (method: string) => sent.filter(item => item.method === method),
    mouse: (type?: string) => sent.filter(item => item.method === "Input.dispatchMouseEvent" && (type === undefined || item.params?.type === type)).map(item => item.params!),
    keys: () => sent.filter(item => item.method === "Input.dispatchKeyEvent").map(item => item.params!),
    clearSent: () => { sent.length = 0; },
    listenerCount: () => listeners.size,
  };
}
export type FakePage = ReturnType<typeof createFakePage>;
