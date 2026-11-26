import { vi } from "vitest";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import type { ChromeTab, ChromeTabGroup, ChromeTabsApi, ChromeWindow } from "../../apps/browser-extension/src/chrome-api";

/**
 * 测试用的内存版 Chrome：窗口、标签页、标签页分组、local 存储。
 * 行为按真实 Chrome 取最小子集：最后一个标签页离开分组时分组自动消失；
 * 标签页被放进别的窗口的分组时会移到那个窗口；导航完成通过 onUpdated 的 status=complete 通知。
 */
interface FakeTab { id: number; windowId: number; url: string; title: string; groupId: number; active: boolean; discarded: boolean; history: string[]; cursor: number }
type UpdatedListener = (tabId: number, changeInfo: { groupId?: number; status?: string; url?: string }, tab: ChromeTab) => void;

export function createFakeChrome() {
  let nextTabId = 100;
  let nextGroupId = 900;
  let nextWindowId = 10;
  const windows = new Map<number, Required<Pick<ChromeWindow, "id" | "type" | "incognito">>>();
  let lastFocusedWindowId: number | null = null;
  const tabs = new Map<number, FakeTab>();
  const groups = new Map<number, ChromeTabGroup>();
  const local: Record<string, unknown> = {};
  const listeners: UpdatedListener[] = [];
  /** 按地址给读取返回的正文；没配置的地址返回「正文」。 */
  const pages = new Map<string, { title?: string; text?: string; contentType?: string }>();

  const titleOf = (url: string) => pages.get(url)?.title ?? `页面 ${url}`;
  const toTab = (tab: FakeTab): ChromeTab => ({
    id: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title,
    groupId: tab.groupId, active: tab.active, discarded: tab.discarded, status: "complete",
  });
  const fire = (tab: FakeTab, changeInfo: Parameters<UpdatedListener>[1]) => {
    for (const listener of listeners) listener(tab.id, changeInfo, toTab(tab));
  };
  const mustTab = (id: number) => {
    const tab = tabs.get(id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  };
  const dropEmptyGroups = () => {
    for (const id of [...groups.keys()]) {
      if (![...tabs.values()].some(tab => tab.groupId === id)) groups.delete(id);
    }
  };
  // 真实 Chrome 的导航是异步的：update 先返回，稍后才发 complete。
  const finishLoading = (tab: FakeTab) => { queueMicrotask(() => { if (tabs.has(tab.id)) fire(tab, { status: "complete", url: tab.url }); }); };
  const load = (tab: FakeTab, url: string, pushHistory = true) => {
    tab.url = url;
    tab.title = titleOf(url);
    if (pushHistory) { tab.history = [...tab.history.slice(0, tab.cursor + 1), url]; tab.cursor = tab.history.length - 1; }
    finishLoading(tab);
  };
  const addTab = (windowId: number, url: string): FakeTab => {
    const tab: FakeTab = { id: nextTabId++, windowId, url, title: titleOf(url), groupId: -1, active: false, discarded: false, history: [url], cursor: 0 };
    tabs.set(tab.id, tab);
    return tab;
  };
  const addWindow = (options: { incognito?: boolean } = {}) => {
    const window = { id: nextWindowId++, type: "normal", incognito: options.incognito ?? false };
    windows.set(window.id, window);
    lastFocusedWindowId = window.id;
    return window;
  };

  const chrome = {
    tabs: {
      query: vi.fn(async (query: { groupId?: number; windowId?: number }) => [...tabs.values()]
        .filter(tab => (query.groupId === undefined || tab.groupId === query.groupId)
          && (query.windowId === undefined || tab.windowId === query.windowId))
        .map(toTab)),
      get: vi.fn(async (id: number) => toTab(mustTab(id))),
      update: vi.fn(async (id: number, properties: { active?: boolean; url?: string }) => {
        const tab = mustTab(id);
        if (properties.active !== undefined) tab.active = properties.active;
        if (properties.url !== undefined) load(tab, properties.url);
        return toTab(tab);
      }),
      create: vi.fn(async (properties: { windowId?: number; url: string; active: false }) => {
        const windowId = properties.windowId ?? lastFocusedWindowId;
        if (windowId === null || !windows.has(windowId)) throw new Error(`No window with id: ${windowId}.`);
        const tab = addTab(windowId, properties.url);
        finishLoading(tab);
        return toTab(tab);
      }),
      remove: vi.fn(async (ids: number | number[]) => {
        for (const id of [ids].flat()) tabs.delete(id);
        dropEmptyGroups();
      }),
      group: vi.fn(async (options: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId: number } }) => {
        const ids = [options.tabIds].flat();
        let group: ChromeTabGroup;
        if (options.groupId !== undefined) {
          const existing = groups.get(options.groupId);
          if (!existing) throw new Error(`No group with id: ${options.groupId}.`);
          group = existing;
        } else {
          const windowId = options.createProperties?.windowId ?? mustTab(ids[0]).windowId;
          group = { id: nextGroupId++, windowId, title: "", color: "grey", collapsed: false };
          groups.set(group.id, group);
        }
        for (const id of ids) {
          const tab = mustTab(id);
          tab.groupId = group.id;
          tab.windowId = group.windowId;
          fire(tab, { groupId: group.id });
        }
        dropEmptyGroups();
        return group.id;
      }),
      ungroup: vi.fn(async (ids: number | number[]) => {
        for (const id of [ids].flat()) {
          const tab = mustTab(id);
          tab.groupId = -1;
          fire(tab, { groupId: -1 });
        }
        dropEmptyGroups();
      }),
      // 与真实 Chrome 一致：没有可去的页时抛错（真实 Chrome 对从没被操作过的页也会这样拒绝）
      goBack: vi.fn(async (id: number) => {
        const tab = mustTab(id);
        if (tab.cursor === 0) throw new Error("Cannot find a next page in history.");
        tab.cursor--; load(tab, tab.history[tab.cursor], false);
      }),
      goForward: vi.fn(async (id: number) => {
        const tab = mustTab(id);
        if (tab.cursor >= tab.history.length - 1) throw new Error("Cannot find a next page in history.");
        tab.cursor++; load(tab, tab.history[tab.cursor], false);
      }),
      onUpdated: { addListener: (listener: UpdatedListener) => { listeners.push(listener); } },
    },
    tabGroups: {
      get: vi.fn(async (id: number) => {
        const group = groups.get(id);
        if (!group) throw new Error(`No group with id: ${id}.`);
        return { ...group };
      }),
      update: vi.fn(async (id: number, properties: { title?: string; color?: "blue"; collapsed?: boolean }) => {
        const group = groups.get(id);
        if (!group) throw new Error(`No group with id: ${id}.`);
        Object.assign(group, properties);
        return { ...group };
      }),
    },
    windows: {
      update: vi.fn(async () => ({})),
      // chrome.windows.get 是必选接口（带调试器的假 Chrome 会换成带窗口状态的版本）
      get: vi.fn(async (windowId: number) => {
        const window = windows.get(windowId);
        if (!window) throw new Error(`No window with id: ${windowId}.`);
        return { ...window };
      }),
      getLastFocused: vi.fn(async () => {
        if (lastFocusedWindowId === null || !windows.has(lastFocusedWindowId)) throw new Error("No last-focused window");
        return { ...windows.get(lastFocusedWindowId)!, focused: true };
      }),
      getAll: vi.fn(async () => [...windows.values()].map(window => ({ ...window }))),
      create: vi.fn(async (options: { url: string; focused: false; type: "normal" }) => {
        const window = { id: nextWindowId++, type: "normal", incognito: false };
        windows.set(window.id, window);
        // 不切到前台：新窗口不成为「最近用过的窗口」
        const tab = addTab(window.id, options.url);
        finishLoading(tab);
        return { ...window, tabs: [toTab(tab)] };
      }),
    },
    scripting: {
      executeScript: vi.fn(async (injection: { target: { tabId: number }; func: (...args: never[]) => unknown }) => {
        const tab = mustTab(injection.target.tabId);
        if (injection.func === readBrowserDocument) {
          const page = pages.get(tab.url);
          return [{ frameId: 0, result: { url: tab.url, title: tab.title, contentType: page?.contentType ?? "text/html", text: page?.text ?? "正文" } }];
        }
        return [{ frameId: 0, result: undefined }];
      }),
    },
    permissions: { contains: vi.fn(async (_permissions: { origins: string[] }) => true) },
    storage: {
      local: {
        get: vi.fn(async (key: string) => (key in local ? { [key]: structuredClone(local[key]) } : {})),
        set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(local, structuredClone(values)); }),
      },
    },
  } satisfies ChromeTabsApi;

  return {
    chrome, tabs, groups, windows, local, pages,
    addWindow,
    /** 用户自己开的标签页（不在任何分组里）。 */
    userTab(url: string, windowId = lastFocusedWindowId!) { return addTab(windowId, url).id; },
    focusWindow(id: number) { lastFocusedWindowId = id; },
    closeAllWindows() { windows.clear(); tabs.clear(); groups.clear(); lastFocusedWindowId = null; },
    /** 用户把标签页拖进某个分组；fireEvent=false 模拟 worker 休眠时漏掉事件。 */
    dragIntoGroup(tabId: number, groupId: number, fireEvent = true) {
      const tab = mustTab(tabId); const group = groups.get(groupId)!;
      tab.groupId = groupId; tab.windowId = group.windowId;
      if (fireEvent) fire(tab, { groupId });
    },
    dragOut(tabId: number) { const tab = mustTab(tabId); tab.groupId = -1; fire(tab, { groupId: -1 }); dropEmptyGroups(); },
    /** 用户在自己的页面里跳到别的地址（不经过扩展）。 */
    userNavigates(tabId: number, url: string) { load(mustTab(tabId), url); },
    /** 用户手动关掉整个分组（连同里面的标签页）。 */
    userClosesGroup(groupId: number) {
      for (const tab of [...tabs.values()]) if (tab.groupId === groupId) tabs.delete(tab.id);
      groups.delete(groupId);
    },
    /**
     * 模拟 Chrome 重启：会话恢复出同名的分组，但分组 ID 全部变了。
     * 标签页 ID 也会变；这里只关心分组，不改标签页。
     */
    restartChrome() {
      const restored = new Map<number, ChromeTabGroup>();
      for (const group of groups.values()) {
        const id = nextGroupId++;
        restored.set(group.id, { ...group, id });
      }
      groups.clear();
      for (const [oldId, group] of restored) {
        groups.set(group.id, group);
        for (const tab of tabs.values()) if (tab.groupId === oldId) tab.groupId = group.id;
      }
    },
  };
}
export type FakeChrome = ReturnType<typeof createFakeChrome>;
