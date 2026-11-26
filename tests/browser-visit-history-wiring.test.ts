import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";
import type {
  BrowserVisitHistoryData,
  BrowserVisitHistoryStore,
} from "../apps/electron/main/browser/browser-visit-history";

vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      getUserAgent: () => "Mozilla/5.0",
      setUserAgent: vi.fn(),
    })),
  },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showMessageBoxSync: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  webContents: { fromId: vi.fn() },
}));

const { BrowserGuestManager } = await import("../apps/electron/main/browser/browser-guest-manager");

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

function createStore(): BrowserVisitHistoryStore & { data: BrowserVisitHistoryData } {
  return {
    data: { urls: {}, visits: [] },
    load() {
      return this.data;
    },
    save(next) {
      this.data = { urls: { ...next.urls }, visits: [...next.visits] };
    },
  };
}

function createManager() {
  const store = createStore();
  const foundation = {
    isBrowserEnabled: () => true,
    getStorageManager: () => ({
      prepareDefault: () => ({
        descriptor: {
          browserStorageId: STORAGE_ID,
          sessionPartition: `persist:ftai-browser-${STORAGE_ID}`,
        },
      }),
    }),
  } as unknown as BrowserFoundationManager;
  const manager = new BrowserGuestManager(foundation, undefined, undefined, store);
  return { manager, store };
}

describe("主进程记录访问", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("记下一次访问，地址与访问各留一条", () => {
    const { manager, store } = createManager();
    expect(manager.recordBrowserVisit({ url: "https://a.com/", transition: "typed" })).toBe(true);
    expect(Object.keys(store.data.urls)).toEqual(["https://a.com/"]);
    expect(store.data.visits).toHaveLength(1);
    expect(store.data.visits[0].transition).toBe("typed");
  });

  it("拒绝危险协议与空白页——payload 来自 Renderer，可能被注入", () => {
    const { manager, store } = createManager();
    expect(manager.recordBrowserVisit({ url: "javascript:alert(1)", transition: "typed" })).toBe(false);
    expect(manager.recordBrowserVisit({ url: "about:blank", transition: "typed" })).toBe(false);
    expect(manager.recordBrowserVisit({ url: "https://a.com/", transition: "伪造来源" })).toBe(false);
    expect(manager.recordBrowserVisit(null)).toBe(false);
    expect(store.data.visits).toHaveLength(0);
  });

  it("回填标题与图标落到地址上，不新建条目", () => {
    const { manager, store } = createManager();
    manager.recordBrowserVisit({ url: "https://a.com/", transition: "typed" });
    expect(manager.annotateBrowserVisit({
      url: "https://a.com/",
      title: "标题",
      faviconUrl: "https://a.com/f.ico",
    })).toBe(true);
    expect(store.data.urls["https://a.com/"].title).toBe("标题");

    // 没访问过的地址不该被 annotate 凭空建出来
    expect(manager.annotateBrowserVisit({ url: "https://never.com/", title: "X" })).toBe(true);
    expect(store.data.urls["https://never.com/"]).toBeUndefined();
  });

  it("超长标题与图标被拒，Renderer 不能借此撑爆历史文件", () => {
    const { manager } = createManager();
    manager.recordBrowserVisit({ url: "https://a.com/", transition: "typed" });
    expect(manager.annotateBrowserVisit({
      url: "https://a.com/",
      title: "长".repeat(4097),
    })).toBe(false);
  });

  it("读取历史时按访问时间倒序，最近的在前", () => {
    const { manager } = createManager();
    manager.recordBrowserVisit({ url: "https://old.com/", transition: "typed" });
    manager.recordBrowserVisit({ url: "https://new.com/", transition: "link" });
    const list = manager.listBrowserVisits();
    expect(list[0].url).toBe("https://new.com/");
    expect(list[list.length - 1].url).toBe("https://old.com/");
  });

  it("读取结果带上标题与图标，列表要显示它们", () => {
    const { manager } = createManager();
    manager.recordBrowserVisit({ url: "https://a.com/", transition: "typed" });
    manager.annotateBrowserVisit({ url: "https://a.com/", title: "标题", faviconUrl: "https://a.com/f.ico" });
    expect(manager.listBrowserVisits()[0]).toMatchObject({
      url: "https://a.com/",
      title: "标题",
      faviconUrl: "https://a.com/f.ico",
    });
  });
});
