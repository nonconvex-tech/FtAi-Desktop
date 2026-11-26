import { beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_BLANK_URL, BROWSER_GUEST_TAB_ID_PREF_KEY } from "@shared/browser/browser-navigation";
import type { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";
import type { BrowserNavigationHistoryStore } from "../apps/electron/main/browser/browser-navigation-history";

const { fromId } = vi.hoisted(() => ({ fromId: vi.fn() }));

vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
      getUserAgent: () => "Mozilla/5.0 Electron/43.4.0 FtAi Desktop/0.10.0",
      setUserAgent: vi.fn(),
    })),
  },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  webContents: { fromId },
}));

const { BrowserGuestManager } = await import("../apps/electron/main/browser/browser-guest-manager");

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";
const PARTITION = `persist:ftai-browser-${STORAGE_ID}`;

const entry = (url: string) => ({ url, title: url });

function createStore(data: Record<string, any> = {}): BrowserNavigationHistoryStore & { data: any } {
  return {
    data,
    load() {
      return this.data;
    },
    save(tabs) {
      this.data = { ...tabs };
    },
  };
}

function createManager(store = createStore()) {
  const foundation = {
    isBrowserEnabled: () => true,
    getStorageManager: () => ({
      prepareDefault: () => ({
        descriptor: { browserStorageId: STORAGE_ID, sessionPartition: PARTITION },
      }),
    }),
  } as unknown as BrowserFoundationManager;
  return { manager: new BrowserGuestManager(foundation, undefined, store), store };
}

/**
 * 可观察状态的假导航栈：断言落在"最终栈长什么样"上，而不是"调了哪些方法"，
 * 这样实现换个等价写法测试不会假红。
 */
function fakeNavigationHistory(mode: "accepted" | "rejected" = "accepted") {
  const state = {
    entries: [] as { url: string; title: string }[],
    index: 0,
    pendingIndex: null as number | null,
  };
  return {
    state,
    /**
     * 驱动一次历史导航落定。
     *
     * goToIndex 在真机上是异步导航，调用后 activeIndex 不会立刻变——把它写成同步的
     * 就测不出"清理跑在导航落定之前，一条都摘不掉"这个真机上出现过的 bug。
     */
    commitPendingNavigation() {
      if (state.pendingIndex === null) return;
      state.index = state.pendingIndex;
      state.pendingIndex = null;
    },
    restore: vi.fn(async ({ entries, index }: { entries: any[]; index: number }) => {
      if (mode === "rejected") {
        // 真拒绝：Guest 已经提交过导航，栈原封不动，此刻停在 about:blank 上
        state.entries = [{ url: BROWSER_BLANK_URL, title: "" }];
        state.index = 0;
        throw new Error("Cannot restore history on webContents that have previously loaded a page.");
      }
      state.entries = entries.map((item) => ({ ...item }));
      state.index = index;
      // 真机行为：restore 自己发起的导航打断了 about:blank，Promise 必定 reject。
      // 栈其实已经换好了，实现不能把这个当成失败。
      throw new Error("ERR_ABORTED (-3) loading 'about:blank'");
    }),
    goToIndex: vi.fn((index: number) => {
      state.pendingIndex = index;
    }),
    removeEntryAtIndex: vi.fn((index: number) => {
      // 实测语义：摘当前条目会被静默忽略；摘掉它之前的一条，活动位置跟着前移
      if (index === state.index) return;
      state.entries.splice(index, 1);
      if (index < state.index) state.index -= 1;
    }),
    getAllEntries: vi.fn(() => state.entries),
    getActiveIndex: vi.fn(() => state.index),
    length: vi.fn(() => state.entries.length),
    getEntryAtIndex: vi.fn((index: number) => state.entries[index]),
  };
}

function createGuest(id: number, nav: ReturnType<typeof fakeNavigationHistory>) {
  const once = new Map<string, (...args: any[]) => void>();
  const on = new Map<string, (...args: any[]) => void>();
  return {
    id,
    isDestroyed: vi.fn(() => false),
    isLoadingMainFrame: vi.fn(() => true),
    setWindowOpenHandler: vi.fn(),
    getURL: vi.fn(() => nav.state.entries[nav.state.index]?.url ?? ""),
    loadURL: vi.fn(async () => {}),
    navigationHistory: nav,
    once: vi.fn((name: string, handler: (...args: any[]) => void) => once.set(name, handler)),
    on: vi.fn((name: string, handler: (...args: any[]) => void) => on.set(name, handler)),
    off: vi.fn(),
    emitOnce: (name: string, ...args: any[]) => once.get(name)?.(...args),
    emitOn: (name: string, ...args: any[]) => on.get(name)?.(...args),
  };
}

function createHost() {
  const listeners = new Map<string, (...args: any[]) => void>();
  return {
    host: {
      on: vi.fn((name: string, handler: (...args: any[]) => void) => listeners.set(name, handler)),
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    },
    fire: (name: string, ...args: any[]) => listeners.get(name)?.(...args),
  };
}

/** 走完 will → did 两步，和真机的 attach 顺序一致 */
function attach(
  fire: (name: string, ...args: any[]) => void,
  guest: ReturnType<typeof createGuest>,
  tabIdPref: string | null,
) {
  const params = {
    src: BROWSER_BLANK_URL,
    webpreferences: tabIdPref === null
      ? "contextIsolation=yes,sandbox=yes"
      : `contextIsolation=yes,sandbox=yes,${BROWSER_GUEST_TAB_ID_PREF_KEY}=${tabIdPref}`,
  };
  fire("will-attach-webview", { preventDefault: vi.fn() }, { partition: PARTITION }, params);
  fire("did-attach-webview", {}, guest);
}

const RECORD = {
  index: 1,
  entries: [entry("https://a"), entry("https://b"), entry("https://c")],
  updatedAtMs: 1,
};

describe("attach 时机恢复导航栈", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("restore 的入参在真实栈末尾补一条空白页哨兵，index 指向哨兵", async () => {
    // src 的导航一定会 commit 并抢占当前条目，拦不住也取消不掉；
    // 给它一个垃圾靶子去撞，真实条目才能毫发无损。
    const { manager, store } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    attach(fire, createGuest(2, nav), "browser:aaa");

    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());
    expect(nav.restore).toHaveBeenCalledWith({
      entries: [...RECORD.entries, { url: BROWSER_BLANK_URL, title: "" }],
      index: 3,
    });
    void store;
  });

  it("恢复完成后落到记录里的 index，并把哨兵连同抢占残留一起摘掉", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");
    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());

    // 复刻真机时序：about:blank 撞在哨兵位上，此刻 activeIndex 仍指着哨兵
    guest.emitOnce("did-finish-load");
    await vi.waitFor(() => expect(nav.goToIndex).toHaveBeenCalledWith(RECORD.index));
    // goToIndex 是异步导航，落定后才轮到 did-navigate
    nav.commitPendingNavigation();
    guest.emitOn("did-navigate", {}, "https://b");

    await vi.waitFor(() => {
      expect(nav.state.entries.map((item) => item.url)).toEqual([
        "https://a",
        "https://b",
        "https://c",
      ]);
    });
    expect(nav.state.index).toBe(RECORD.index);
  });

  it("抢占残留分几次冒出来也要清干净——一次性清理会漏，栈顶就留下空白页", async () => {
    // 这是真机上出现过的 bug：清理挂在 setImmediate 上，那一刻 goToIndex 的导航
    // 还没落定、activeIndex 还指着哨兵，循环一条都摘不掉；紧接着又多冒一条，
    // 于是栈顶稳定留下两条 about:blank，一直点前进就能撞见。
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");
    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());

    guest.emitOnce("did-finish-load");
    await vi.waitFor(() => expect(nav.goToIndex).toHaveBeenCalledWith(RECORD.index));

    // 导航还没落定，activeIndex 仍指着哨兵——此刻做任何清理都无从下手
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nav.state.entries).toHaveLength(RECORD.entries.length + 1);

    // 第一次：goToIndex 落定，此时栈里只有哨兵那一条残留
    nav.commitPendingNavigation();
    guest.emitOn("did-navigate", {}, "https://b");
    // 第二次：抢占的 about:blank 又 commit 一次，栈顶再添一条
    nav.state.entries.push({ url: BROWSER_BLANK_URL, title: "" });
    guest.emitOn("did-navigate", {}, "https://b");

    await vi.waitFor(() => {
      expect(nav.state.entries.map((item) => item.url)).toEqual([
        "https://a",
        "https://b",
        "https://c",
      ]);
    });
  });

  it("清理只吃栈顶连着的空白页，中间夹着的不动", async () => {
    // 只清尾部连续段，避免把用户自己访问过的空白页从前进历史里抹掉
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");
    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());

    guest.emitOnce("did-finish-load");
    await vi.waitFor(() => expect(nav.goToIndex).toHaveBeenCalledWith(RECORD.index));
    nav.commitPendingNavigation();
    // 当前停在 index=1，栈顶是 [空白页(哨兵), 真实页, 空白页]
    nav.state.entries = [
      entry("https://a"),
      entry("https://b"),
      entry(BROWSER_BLANK_URL),
      entry("https://user-visited"),
      entry(BROWSER_BLANK_URL),
    ];
    nav.state.index = 1;
    guest.emitOn("did-navigate", {}, "https://b");

    await vi.waitFor(() => {
      expect(nav.state.entries.map((item) => item.url)).toEqual([
        "https://a",
        "https://b",
        BROWSER_BLANK_URL,
        "https://user-visited",
      ]);
    });
  });

  it("restore 的 Promise 必然 reject，实现不能据此判失败而中断后续步骤", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");

    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());
    guest.emitOnce("did-finish-load");
    // reject 被吞掉之后，收尾步骤照常跑
    await vi.waitFor(() => expect(nav.goToIndex).toHaveBeenCalledWith(RECORD.index));
    nav.commitPendingNavigation();
  });

  it("没有持久化记录时不碰导航栈，让 src 正常加载", async () => {
    const { manager } = createManager(createStore());
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    attach(fire, createGuest(2, nav), "browser:zzz");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nav.restore).not.toHaveBeenCalled();
  });

  it("webpreferences 里没有标签 id 时不恢复，不拿别的标签的历史顶上", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    attach(fire, createGuest(2, nav), null);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nav.restore).not.toHaveBeenCalled();
  });

  it("标签 id 用过即弃：下一个 Guest 没带 id 时不会顺走上一个的历史", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);

    const first = fakeNavigationHistory();
    attach(fire, createGuest(2, first), "browser:aaa");
    await vi.waitFor(() => expect(first.restore).toHaveBeenCalled());

    // 第二个 Guest 只有 did 没有 will 带 id（真机上是并发创建时的错位），必须落空
    const second = fakeNavigationHistory();
    fire("did-attach-webview", {}, createGuest(3, second));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second.restore).not.toHaveBeenCalled();
  });

  it("restore 被真拒绝时把目标页面自己加载出来，不把标签晾在空白页上", async () => {
    // 假失败（ERR_ABORTED）栈已经换好，真拒绝栈原封不动——两者只能靠栈区分。
    // 分不清就会让用户对着一个永远空白的标签。
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory("rejected");
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");

    await vi.waitFor(() => expect(guest.loadURL).toHaveBeenCalledWith("https://b"));
  });

  it("恢复成功时不该多此一举再 loadURL 一次，那会在栈顶压上重复条目", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:aaa");

    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(guest.loadURL).not.toHaveBeenCalled();
  });

  it("记录里只剩空白页时对外就不算有历史，免得渲染进程白挂一个占位页", async () => {
    // 渲染进程靠 hasNavigationHistory 决定要不要挂空白页占位并交出加载权。
    // 它说有、主进程滤完发现没得恢复，标签就永远停在空白页了，两边口径必须一致。
    const { manager } = createManager(createStore({
      "browser:aaa": { index: 0, entries: [entry(BROWSER_BLANK_URL)], updatedAtMs: 1 },
    }));
    expect(manager.hasNavigationHistory("browser:aaa")).toBe(false);
  });

  it("记录里有真实条目时照常算有历史", async () => {
    const { manager } = createManager(createStore({ "browser:aaa": RECORD }));
    expect(manager.hasNavigationHistory("browser:aaa")).toBe(true);
  });

  it("存量污染记录里的空白页条目不会被恢复进栈", async () => {
    // 线上文件现存形状：restore 失败后回退 loadURL 留下的坏栈被存了回去
    const polluted = {
      index: 1,
      entries: [entry(BROWSER_BLANK_URL), entry("https://example.com/")],
      updatedAtMs: 1,
    };
    const { manager } = createManager(createStore({ "browser:aaa": polluted }));
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    attach(fire, createGuest(2, nav), "browser:aaa");

    await vi.waitFor(() => expect(nav.restore).toHaveBeenCalled());
    expect(nav.restore).toHaveBeenCalledWith({
      entries: [entry("https://example.com/"), { url: BROWSER_BLANK_URL, title: "" }],
      index: 1,
    });
  });
});

describe("从空白页起步的标签，首次真实导航后摘掉栈底占位", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("栈变成 [about:blank, 真实页] 时摘掉栈底，后退按钮随之变灰", async () => {
    const { manager } = createManager(createStore());
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:zzz");

    nav.state.entries = [entry(BROWSER_BLANK_URL), entry("https://example.com/")];
    nav.state.index = 1;
    guest.emitOn("did-navigate", {}, "https://example.com/");

    await vi.waitFor(() => {
      expect(nav.state.entries.map((item) => item.url)).toEqual(["https://example.com/"]);
    });
    expect(nav.state.index).toBe(0);
  });

  it("栈底不是空白页时一条都不动", async () => {
    const { manager } = createManager(createStore());
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:zzz");

    nav.state.entries = [entry("https://a"), entry("https://b")];
    nav.state.index = 1;
    guest.emitOn("did-navigate", {}, "https://b");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nav.removeEntryAtIndex).not.toHaveBeenCalled();
  });

  it("还停在空白页本身时不摘，否则新标签页会连当前条目一起没了", async () => {
    const { manager } = createManager(createStore());
    const { host, fire } = createHost();
    manager.attachToHost(host as never);
    const nav = fakeNavigationHistory();
    const guest = createGuest(2, nav);
    attach(fire, guest, "browser:zzz");

    nav.state.entries = [entry(BROWSER_BLANK_URL)];
    nav.state.index = 0;
    guest.emitOn("did-navigate", {}, BROWSER_BLANK_URL);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nav.removeEntryAtIndex).not.toHaveBeenCalled();
  });
});

it('restore 等待期间空白页已结束时，不再等待一个已经错过的加载事件', async () => {
  const { manager } = createManager(createStore({ 'browser:early': { index: 0, entries: [entry('https://proof.test/popup')], updatedAtMs: 1 } }));
  const { host, fire } = createHost(); manager.attachToHost(host as never);
  const nav = fakeNavigationHistory(), guest = createGuest(2, nav);
  guest.isLoadingMainFrame.mockReturnValue(false);
  nav.restore.mockImplementationOnce(async ({ entries, index }) => {
    nav.state.entries = entries; nav.state.index = index;
    guest.emitOnce('did-finish-load');
    throw new Error('ERR_ABORTED (-3)');
  });
  attach(fire, guest, 'browser:early');
  await vi.waitFor(() => expect(nav.state.pendingIndex).toBe(0), { timeout: 300 });
  nav.commitPendingNavigation();
  expect(nav.getEntryAtIndex(nav.getActiveIndex())?.url).toBe('https://proof.test/popup');
});

it('已请求恢复位置后 src 空白导航再次抢占，也重新回到记录位置', async () => {
  const record = { index: 0, entries: [entry('https://proof.test/popup')], updatedAtMs: 1 };
  const { manager } = createManager(createStore({ 'browser:latesrc': record }));
  const { host, fire } = createHost(); manager.attachToHost(host as never);
  const nav = fakeNavigationHistory(), guest = createGuest(2, nav);
  guest.isLoadingMainFrame.mockReturnValue(false);
  attach(fire, guest, 'browser:latesrc');
  await vi.waitFor(() => expect(nav.state.pendingIndex).toBe(0));
  nav.commitPendingNavigation();
  // 初始 src 比 restore 发起的选择更晚 commit：不能只摘非活动尾项而把当前哨兵留在屏幕上。
  nav.state.entries.push(entry(BROWSER_BLANK_URL)); nav.state.index = nav.state.entries.length - 1;
  guest.emitOn('did-finish-load');
  expect(nav.state.pendingIndex).toBe(0);
  nav.commitPendingNavigation();
  expect(nav.getEntryAtIndex(nav.getActiveIndex())?.url).toBe('https://proof.test/popup');
});

it('restore 的 Promise 尚未结束时，加载事件仍能推进真实导航位置', async () => {
  const record = { index: 0, entries: [entry('https://proof.test/popup')], updatedAtMs: 1 };
  const { manager } = createManager(createStore({ 'browser:pending': record }));
  const { host, fire } = createHost(); manager.attachToHost(host as never);
  const nav = fakeNavigationHistory(), guest = createGuest(2, nav);
  nav.restore.mockImplementationOnce(({ entries, index }) => {
    nav.state.entries = entries; nav.state.index = index;
    return new Promise<void>(() => {});
  });
  attach(fire, guest, 'browser:pending');
  guest.emitOnce('did-finish-load');
  expect(nav.state.pendingIndex).toBe(0);
});
