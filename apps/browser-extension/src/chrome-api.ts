/** 仅声明通道实际使用的 Chrome API；读页只在主框架隔离环境注入固定函数。 */
export interface ChromeTab {
  id?: number;
  title?: string;
  url?: string;
  favIconUrl?: string;
  active: boolean;
  windowId: number;
  discarded?: boolean;
  /** 不在任何分组时为 -1（chrome.tabGroups.TAB_GROUP_ID_NONE）。 */
  groupId?: number;
  status?: "loading" | "complete" | "unloaded";
}
export interface ChromeWindow { id?: number; type?: string; incognito?: boolean; focused?: boolean }
export interface ChromeTabGroup { id: number; windowId: number; title?: string; color?: string; collapsed?: boolean }
export interface ChromeTabsApi {
  tabs: {
    query(query: { groupId?: number; windowId?: number }): Promise<ChromeTab[]>;
    get(tabId: number): Promise<ChromeTab>;
    update(tabId: number, properties: { active?: boolean; url?: string }): Promise<ChromeTab>;
    create(properties: { windowId?: number; url: string; active: false }): Promise<ChromeTab>;
    remove(tabIds: number | number[]): Promise<void>;
    group(options: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId: number } }): Promise<number>;
    ungroup(tabIds: number | number[]): Promise<void>;
    goBack(tabId: number): Promise<void>;
    goForward(tabId: number): Promise<void>;
    onUpdated: ChromeEvent<(tabId: number, changeInfo: { groupId?: number; status?: string; url?: string }, tab: ChromeTab) => void>;
    /**
     * Chrome 休眠 / 预渲染替换后标签页会换新 ID。可选：旧测试的假 Chrome 没有这个接口，真实 Chrome 一定有。
     */
    onReplaced?: ChromeEvent<(addedTabId: number, removedTabId: number) => void>;
    /** 标签页被关掉。可选：旧测试的假 Chrome 没有。 */
    onRemoved?: ChromeEvent<(tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void>;
  };
  tabGroups: {
    get(groupId: number): Promise<ChromeTabGroup>;
    update(groupId: number, properties: { title?: string; color?: "blue"; collapsed?: boolean }): Promise<ChromeTabGroup>;
  };
  windows: {
    getLastFocused(options: { windowTypes: ["normal"] }): Promise<ChromeWindow>;
    getAll(options: { windowTypes: ["normal"] }): Promise<ChromeWindow[]>;
    create(options: { url: string; focused: false; type: "normal" }): Promise<ChromeWindow & { tabs?: ChromeTab[] }>;
  };
  scripting: {
    // args：给注入函数传参（代理光标要传坐标）；函数本身仍必须自包含
    executeScript<T>(injection: { target: { tabId: number }; func: (...args: never[]) => T; args?: unknown[] }):
      Promise<{ frameId: number; result?: T }[]>;
  };
  permissions: {
    contains(permissions: { origins: string[] }): Promise<boolean>;
  };
  storage: {
    /** 对话 → 分组的映射要跨 worker 回收与 FtAi 重启保留，放在 local；会话级身份仍在 session。 */
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(values: Record<string, unknown>): Promise<void>;
    };
  };
}
interface ChromeEvent<Listener> { addListener(listener: Listener): void }
export interface NativePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: ChromeEvent<(message: unknown) => void>;
  onDisconnect: ChromeEvent<() => void>;
}
export interface ChromeApi extends ChromeTabsApi {
  alarms: {
    get(name: string): Promise<{ name: string; periodInMinutes?: number } | undefined>;
    create(name: string, info: { periodInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    onAlarm: ChromeEvent<(alarm: { name: string }) => void>;
  };
  runtime: {
    id: string;
    connectNative(name: string): NativePort;
    getManifest(): { version: string };
    lastError?: { message?: string };
    onStartup: ChromeEvent<() => void>;
  };
  storage: ChromeTabsApi["storage"] & { session: {
    get(key: string): Promise<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
  } };
}
