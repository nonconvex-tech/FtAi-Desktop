import { vi } from "vitest";
import { createFakeChrome } from "./fake-chrome-groups";
import type { ChromeTab } from "../../apps/browser-extension/src/chrome-api";

/**
 * 测试用的内存版 Chrome 调试器：在 fake-chrome-groups 的假 Chrome 上补 chrome.debugger 与 tabs.onCreated。
 *
 * 行为按真实 Chrome 取最小子集，专门用来抓「重复挂载」「没挂就发命令」「泄漏的调试器」：
 * - 同一个标签页重复 attach 会拒绝（真实 Chrome：Another debugger is already attached）；
 * - 没 attach 就 detach / sendCommand 会拒绝；扩展自己 detach 不会触发 onDetach；
 * - 用户点提示条「取消」→ onDetach(reason = canceled_by_user)，挂着的命令被拒绝；
 * - 标签页被关 → onDetach(reason = target_closed)，挂着的命令被拒绝。
 */
type EventListener = (source: { tabId?: number }, method: string, params?: unknown) => void;
type DetachListener = (source: { tabId?: number }, reason: string) => void;
type CreatedListener = (tab: ChromeTab & { openerTabId?: number; pendingUrl?: string }) => void;
interface Pending { reject: (error: Error) => void }

export function createFakeDebuggerChrome() {
  const f = createFakeChrome();
  const attached = new Set<number>();
  const eventListeners: EventListener[] = [];
  const detachListeners: DetachListener[] = [];
  const createdListeners: CreatedListener[] = [];
  // webNavigation.onCreatedNavigationTarget 与 tabs.onReplaced
  type NavigationTargetListener = (details: { sourceTabId: number; sourceFrameId: number; sourceProcessId: number; tabId: number; url: string; timeStamp: number }) => void;
  type ReplacedListener = (addedTabId: number, removedTabId: number) => void;
  const navigationTargetListeners: NavigationTargetListener[] = [];
  const replacedListeners: ReplacedListener[] = [];
  const pending = new Map<number, Set<Pending>>();
  const openers = new Map<number, number>();
  /** 按方法名定制命令的返回（可以是函数）；没配置的方法返回 {}。 */
  const responses = new Map<string, unknown | ((params: Record<string, unknown> | undefined, tabId: number) => unknown)>();
  /** 记下所有发出去的命令，按时间顺序。 */
  const commands: { tabId: number; method: string; params?: Record<string, unknown> }[] = [];
  /** 事件日志：attach / detach / command，用来断言先后顺序。 */
  const order: string[] = [];
  const attachFailures = new Map<number, string>();
  /** 别的工具（开发者工具、其他扩展）附着的标签页：我们 detach 它会失败（Chrome 报"没有附着"），不能被我们动。 */
  const otherAttached = new Set<number>();
  // 有未保存内容的页——关它（chrome.tabs.remove）会弹「离开此网站？」，而 tabs.remove 在弹窗没人点之前一直不返回
  const unsaved = new Set<number>();
  /** Page.close 之后正等着用户在「离开此网站？」上做选择的标签页。 */
  const pendingClose = new Set<number>();
  type RemovedListener = (tabId: number, info: { windowId: number; isWindowClosing: boolean }) => void;
  const removedListeners: RemovedListener[] = [];
  let attachGate: Promise<void> | null = null;
  let commandGate: ((tabId: number, method: string) => Promise<void> | null) | null = null;

  const dropPending = (tabId: number, message: string) => {
    for (const item of pending.get(tabId) ?? []) item.reject(new Error(message));
    pending.delete(tabId);
  };
  const fireDetach = (tabId: number, reason: string) => {
    for (const listener of detachListeners) listener({ tabId }, reason);
  };

  const debuggerApi = {
    attach: vi.fn(async (target: { tabId: number }, _version: string) => {
      order.push(`attach:${target.tabId}`);
      if (attachGate) await attachGate;
      const failure = attachFailures.get(target.tabId);
      if (failure) throw new Error(failure);
      if (!f.tabs.has(target.tabId)) throw new Error(`No tab with id: ${target.tabId}.`);
      if (attached.has(target.tabId)) throw new Error(`Another debugger is already attached to the tab with id: ${target.tabId}.`);
      attached.add(target.tabId);
    }),
    detach: vi.fn(async (target: { tabId: number }) => {
      order.push(`detach:${target.tabId}`);
      if (!attached.has(target.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`);
      attached.delete(target.tabId);
      dropPending(target.tabId, "Detached while handling command.");
    }),
    sendCommand: vi.fn(async (target: { tabId: number }, method: string, params?: Record<string, unknown>) => {
      if (!attached.has(target.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`);
      order.push(`command:${target.tabId}:${method}`);
      commands.push({ tabId: target.tabId, method, params });
      const gate = commandGate?.(target.tabId, method);
      const set = pending.get(target.tabId) ?? new Set<Pending>();
      pending.set(target.tabId, set);
      return await new Promise<unknown>((resolve, reject) => {
        const item = { reject };
        set.add(item);
        const finish = () => {
          set.delete(item);
          const response = responses.get(method);
          try { resolve(typeof response === "function" ? response(params, target.tabId) : response ?? {}); }
          catch (error) { reject(error); }
        };
        if (gate) void gate.then(finish); else finish();
      });
    }),
    // chrome.debugger.getTargets 列出所有目标及其是否已附着（不区分是谁附着的，和真实 Chrome 一样）
    getTargets: vi.fn(async () => [
      ...[...f.tabs.keys()].map(tabId => ({ type: "page", id: `target-${tabId}`, tabId, attached: attached.has(tabId) || otherAttached.has(tabId), title: "", url: "", faviconUrl: "" })),
      { type: "background_page", id: "target-bg", extensionId: "other-extension", attached: true, title: "", url: "", faviconUrl: "" },
    ]),
    onEvent: { addListener: (listener: EventListener) => { eventListeners.push(listener); } },
    onDetach: { addListener: (listener: DetachListener) => { detachListeners.push(listener); } },
  };

  // 关标签页：先把调试器和挂着的命令收拾掉，再走 fake-chrome-groups 假 Chrome 的关闭
  const originalRemove = f.chrome.tabs.remove.getMockImplementation()!;
  // 真实 Chrome 里，chrome.tabs.remove 对有未保存内容的页弹出的「离开此网站？」确认框，之后挂调试器也点不掉——
  // 这里记成"残留的确认框"，用来断言归档后 Chrome 里不留这种弹窗
  const residualConfirms = new Set<number>();
  const removeInternal = async (ids: number | number[]) => {
    for (const id of [ids].flat()) {
      const windowId = f.tabs.get(id)?.windowId ?? -1;
      if (attached.delete(id)) { dropPending(id, "Target closed."); fireDetach(id, "target_closed"); }
      queueMicrotask(() => { for (const listener of removedListeners) listener(id, { windowId, isWindowClosing: false }); });
    }
    await originalRemove(ids);
  };
  f.chrome.tabs.remove.mockImplementation(async (ids: number | number[]) => {
    // 真实 Chrome：有未保存内容的页，tabs.remove 弹出「离开此网站？」后一直不返回（没人点就一直挂着），标签页也没关
    const dirty = [ids].flat().filter(id => unsaved.has(id));
    if (dirty.length) { for (const id of dirty) residualConfirms.add(id); return new Promise<void>(() => {}); }
    await removeInternal(ids);
  });
  // 页面自己关掉（Page.close 的结果，或在「离开此网站？」上选了离开）
  const closeNow = (tabId: number) => { unsaved.delete(tabId); pendingClose.delete(tabId); void removeInternal(tabId); };
  const emitToListeners = (tabId: number, method: string, params: unknown) => { for (const listener of eventListeners) listener({ tabId }, method, params); };
  // Page.close：没有未保存内容 → 页面直接关掉；有 → 弹出 beforeunload 对话框，页面保留，等对话框被处理
  responses.set("Page.close", (_params, tabId) => {
    if (unsaved.has(tabId)) {
      pendingClose.add(tabId);
      emitToListeners(tabId, "Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: f.tabs.get(tabId)?.url ?? "", hasBrowserHandler: false, defaultPrompt: "" });
    } else setTimeout(() => closeNow(tabId), 0);      // 真实 Chrome：命令结果先回来，页面随后才关
    return {};
  });
  responses.set("Page.handleJavaScriptDialog", (params, tabId) => {
    if (pendingClose.has(tabId)) {
      if (params?.accept === true) setTimeout(() => closeNow(tabId), 0);
      else { pendingClose.delete(tabId); emitToListeners(tabId, "Page.javascriptDialogClosed", { result: false, userInput: "" }); }
    }
    return {};
  });

  // 真实 Chrome 一个窗口里只有一个前台标签页
  const originalUpdate = f.chrome.tabs.update.getMockImplementation()!;
  f.chrome.tabs.update.mockImplementation(async (id: number, properties: { active?: boolean; url?: string }) => {
    if (properties.active === true) {
      const tab = f.tabs.get(id);
      if (tab) for (const other of f.tabs.values()) if (other.windowId === tab.windowId) other.active = false;
    }
    return originalUpdate(id, properties);
  });
  const originalGet = f.chrome.tabs.get.getMockImplementation()!;
  f.chrome.tabs.get.mockImplementation(async (id: number) => ({ ...(await originalGet(id)), ...(openers.has(id) ? { openerTabId: openers.get(id) } : {}) }));

  // 窗口状态与类型（光标只在普通窗口、没最小化的当前页上画）；没设置过的窗口是 normal
  const withState = (window: { id: number; type: string; incognito: boolean; state?: string }) => ({ ...window, state: window.state ?? "normal" });
  const originalGetAll = f.chrome.windows.getAll.getMockImplementation()!;
  f.chrome.windows.getAll.mockImplementation(async (options: never) => (await originalGetAll(options)).map(window => withState(window as never)));
  const originalGetLastFocused = f.chrome.windows.getLastFocused.getMockImplementation()!;
  f.chrome.windows.getLastFocused.mockImplementation(async (options: never) => withState((await originalGetLastFocused(options)) as never));
  const windowsGet = vi.fn(async (windowId: number) => {
    const window = f.windows.get(windowId);
    if (!window) throw new Error(`No window with id: ${windowId}.`);
    return withState(window as never);
  });
  // 真实 Chrome：窗口里最后一个标签页被挪走，窗口自动消失；也可以直接 remove 窗口（连同里面的标签页）
  const dropEmptyWindows = () => {
    for (const id of [...f.windows.keys()]) if (![...f.tabs.values()].some(tab => tab.windowId === id)) f.windows.delete(id);
  };
  const originalGroup = f.chrome.tabs.group.getMockImplementation()!;
  f.chrome.tabs.group.mockImplementation(async (options: never) => { const result = await originalGroup(options); dropEmptyWindows(); return result; });
  const windowsRemove = vi.fn(async (windowId: number) => {
    for (const tab of [...f.tabs.values()]) if (tab.windowId === windowId) f.tabs.delete(tab.id);
    f.windows.delete(windowId);
  });

  const chrome = Object.assign(f.chrome, {
    debugger: debuggerApi,
    windows: Object.assign(f.chrome.windows, { get: windowsGet, remove: windowsRemove }),
    tabs: Object.assign(f.chrome.tabs, {
      onCreated: { addListener: (listener: CreatedListener) => { createdListeners.push(listener); } },
      onReplaced: { addListener: (listener: ReplacedListener) => { replacedListeners.push(listener); } },
      onRemoved: { addListener: (listener: RemovedListener) => { removedListeners.push(listener); } },
    }),
    webNavigation: { onCreatedNavigationTarget: { addListener: (listener: NavigationTargetListener) => { navigationTargetListeners.push(listener); } } },
  });
  const fireNavigationTarget = (sourceTabId: number, tabId: number, url: string) => {
    for (const listener of navigationTargetListeners) listener({ sourceTabId, sourceFrameId: 0, sourceProcessId: 1, tabId, url, timeStamp: Date.now() });
  };

  return {
    ...f,
    chrome,
    attached, commands, order, responses,
    /** 命令序列里的方法名（只看某个标签页时传 tabId）。 */
    methods: (tabId?: number) => commands.filter(item => tabId === undefined || item.tabId === tabId).map(item => item.method),
    /** 让下一次 attach 失败（比如开着开发者工具、Chrome 内部页）。 */
    failAttach: (tabId: number, message = "Cannot attach to this target.") => { attachFailures.set(tabId, message); },
    clearAttachFailure: (tabId: number) => { attachFailures.delete(tabId); },
    /** attach 卡住直到 release；用来制造「挂载进行中」。 */
    holdAttach: () => {
      let release!: () => void;
      attachGate = new Promise<void>(resolve => { release = () => { attachGate = null; resolve(); }; });
      return release;
    },
    /** 命令卡住直到 release；匹配函数返回 true 的命令才卡。 */
    holdCommands: (match: (tabId: number, method: string) => boolean = () => true) => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = () => { commandGate = null; resolve(); }; });
      commandGate = (tabId, method) => (match(tabId, method) ? gate : null);
      return release;
    },
    /** 标记标签页有未保存内容：tabs.remove 会挂起；Page.close 会弹 beforeunload 对话框并保留页面。 */
    markUnsaved(tabId: number) { unsaved.add(tabId); },
    unsaved, residualConfirms,
    /** 上一个 worker 遗留的调试器：Chrome 里这个标签页还挂着我们的调试器，但新的会话对象不知道。 */
    staleAttach(tabId: number) { attached.add(tabId); },
    /** 开发者工具 / 其他扩展附着的标签页。 */
    otherClientAttach(tabId: number) { otherAttached.add(tabId); },
    otherAttached,
    /** 用户点了 Chrome 顶部提示条上的「取消」。 */
    userCancelsDebugger(tabId: number) {
      if (!attached.delete(tabId)) return;
      dropPending(tabId, "Detached while handling command.");
      fireDetach(tabId, "canceled_by_user");
    },
    /** 页面（调试协议）发出的事件，比如对话框弹出。 */
    emit(tabId: number, method: string, params?: unknown) { for (const listener of eventListeners) listener({ tabId }, method, params); },
    emitRaw(source: { tabId?: number }, method: string, params?: unknown) { for (const listener of eventListeners) listener(source, method, params); },
    /** 页面自己开了新标签页（target=_blank、window.open）：默认抢前台，和真实 Chrome 一致。 */
    async pageOpensTab(openerTabId: number, url: string, options: { active?: boolean } = {}) {
      const opener = f.tabs.get(openerTabId)!;
      const created = await f.chrome.tabs.create({ windowId: opener.windowId, url, active: false });
      openers.set(created.id!, openerTabId);
      if (options.active ?? true) {
        for (const other of f.tabs.values()) if (other.windowId === opener.windowId) other.active = false;
        f.tabs.get(created.id!)!.active = true;
      }
      const tab = await f.chrome.tabs.get(created.id!);
      for (const listener of createdListeners) listener({ ...tab, pendingUrl: url });
      return created.id!;
    },
    /**
     * target=_blank 链接打开的新标签页：默认断开 opener（没有 openerTabId），Chrome 只通过
     * webNavigation.onCreatedNavigationTarget 告诉扩展「它是从哪一页导航出来的」。
     * events：created = 只发 tabs.onCreated（无 opener）；target = 再发 onCreatedNavigationTarget；
     * withOpenerToo = onCreated 里也带 openerTabId（两个事件同时指向同一个来源，用来锁"只收编一次"）；
     * order：onCreated 与 onCreatedNavigationTarget 的先后。
     */
    async linkOpensTab(sourceTabId: number, url: string, options: { active?: boolean; withOpenerToo?: boolean; order?: "created-first" | "target-first"; navigationTarget?: boolean } = {}) {
      const source = f.tabs.get(sourceTabId)!;
      const created = await f.chrome.tabs.create({ windowId: source.windowId, url, active: false });
      if (options.withOpenerToo) openers.set(created.id!, sourceTabId);
      if (options.active ?? true) {
        for (const other of f.tabs.values()) if (other.windowId === source.windowId) other.active = false;
        f.tabs.get(created.id!)!.active = true;
      }
      const tab = await f.chrome.tabs.get(created.id!);
      const fireCreated = () => { for (const listener of createdListeners) listener({ ...tab, pendingUrl: url }); };
      const fireTarget = () => { if (options.navigationTarget ?? true) fireNavigationTarget(sourceTabId, created.id!, url); };
      if (options.order === "target-first") { fireTarget(); fireCreated(); } else { fireCreated(); fireTarget(); }
      return created.id!;
    },
    /** 链接 / 脚本打开独立小窗，同样没有 opener，只有 onCreatedNavigationTarget。 */
    async linkOpensPopupWindow(sourceTabId: number, url: string, options: { withOpenerToo?: boolean; navigationTarget?: boolean } = {}) {
      const created = await f.chrome.windows.create({ url, focused: false, type: "normal" });
      (f.windows.get(created.id!) as { type: string }).type = "popup";
      const tabId = created.tabs![0].id!;
      if (options.withOpenerToo) openers.set(tabId, sourceTabId);
      f.tabs.get(tabId)!.active = true;
      const tab = await f.chrome.tabs.get(tabId);
      for (const listener of createdListeners) listener({ ...tab, pendingUrl: url });
      if (options.navigationTarget ?? true) fireNavigationTarget(sourceTabId, tabId, url);
      return { windowId: created.id!, tabId };
    },
    /**
     * Chrome 休眠 / 预渲染替换后，标签页换了新 ID：旧 ID 消失，新标签页接替它的窗口、分组、地址和前后台状态，
     * 随后触发 tabs.onReplaced(addedTabId, removedTabId)。若旧标签页挂着调试器，调试器随旧标签页一起没了。
     */
    async replaceTab(oldId: number) {
      const old = f.tabs.get(oldId)!;
      const created = await f.chrome.tabs.create({ windowId: old.windowId, url: old.url, active: false });
      const next = f.tabs.get(created.id!)!;
      Object.assign(next, { groupId: old.groupId, active: old.active, title: old.title, history: [...old.history], cursor: old.cursor });
      if (openers.has(oldId)) openers.set(next.id, openers.get(oldId)!);
      f.tabs.delete(oldId);
      attached.delete(oldId);
      for (const listener of replacedListeners) listener(next.id, oldId);
      return next.id;
    },
    /** 页面用 window.open 弹出独立小窗（新窗口，类型 popup），小窗里的标签页带 opener。 */
    async pageOpensPopupWindow(openerTabId: number, url: string) {
      const created = await f.chrome.windows.create({ url, focused: false, type: "normal" });
      (f.windows.get(created.id!) as { type: string }).type = "popup";
      const tabId = created.tabs![0].id!;
      openers.set(tabId, openerTabId);
      f.tabs.get(tabId)!.active = true;
      const tab = await f.chrome.tabs.get(tabId);
      for (const listener of createdListeners) listener({ ...tab, pendingUrl: url });
      return { windowId: created.id!, tabId };
    },
    setWindowState(windowId: number, state: string) { (f.windows.get(windowId) as { state?: string }).state = state; },
    setWindowType(windowId: number, type: string) { (f.windows.get(windowId) as { type: string }).type = type; },
    /** 用户把某个标签页切到前台。 */
    activate(tabId: number) {
      const tab = f.tabs.get(tabId)!;
      for (const other of f.tabs.values()) if (other.windowId === tab.windowId) other.active = false;
      tab.active = true;
    },
    activeTabIn(windowId: number) { return [...f.tabs.values()].find(tab => tab.windowId === windowId && tab.active)?.id; },
    /** 用户关掉标签页（会带走调试器）。 */
    async closeTab(tabId: number) { await chrome.tabs.remove(tabId); },
    /** 注入过的函数列表，按时间顺序。 */
    injected: (tabId?: number) => f.chrome.scripting.executeScript.mock.calls
      .filter(([injection]) => tabId === undefined || injection.target.tabId === tabId)
      .map(([injection]) => injection),
  };
}
export type FakeDebuggerChrome = ReturnType<typeof createFakeDebuggerChrome>;
