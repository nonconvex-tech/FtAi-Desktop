// @vitest-environment jsdom
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { BrowserLayer } from "@/components/react/chat/Browser";
import { BrowserContent } from "@/components/react/panels/BrowserContent";
import {
  GeneralSettings,
  splitLicenseDocumentChunks,
} from "@/components/react/settings/GeneralSettings";
import { createApplication } from "@/stores/react/application";
import { createBrowser } from "@/stores/react/browser";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { createShell } from "@/stores/react/shell";
import { isWebDocumentPath, serveWebDocument } from "../apps/electron/main/host/web-app";
import { applicationFixture, hostSession } from "./helpers/react-application";
import { browserSettingsFixture } from "./helpers/react-browser-settings";
import { settingsFixture } from "./helpers/react-settings";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {},
  } as DOMRect;
}

describe("BrowserLayer 监听收窄、rAF 合帧与 syncGeometry 两阶段读写分离", () => {
  it("BrowserLayer 不再向 window 注册全局捕获 scroll 监听，window.resize 经 rAF 合帧", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    const frameQueue = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frameQueue.set(++nextFrame, cb);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frameQueue.delete(id);
    });

    const addSpy = vi.spyOn(window, "addEventListener");
    const f = browserSettingsFixture();
    const app = createApplication(f.services);
    await app.ready;
    expect(app.store.getState().phase).toBe("ready");
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    cleanup.push(async () => {
      await act(async () => root.unmount());
      app.dispose();
    });

    await act(async () =>
      root.render(
        h(
          StrictMode,
          null,
          h(ApplicationProvider, { application: app }, h(BrowserLayer, { visible: true })),
        ),
      ),
    );

    const scrollCalls = addSpy.mock.calls.filter(([type]) => type === "scroll");
    expect(scrollCalls).toHaveLength(0);

    const resizeCalls = addSpy.mock.calls.filter(([type]) => type === "resize");
    expect(resizeCalls.length).toBeGreaterThan(0);

    // 同一帧内连续触发多次 resize，仅合并排入 1 帧 rAF；执行该帧后才同步几何。
    const syncSpy = vi.spyOn(app.browserRuntime, "scheduleSyncGeometry");
    frameQueue.clear();
    const beforeCalls = nextFrame;
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(syncSpy).toHaveBeenCalledTimes(3);
    expect(nextFrame - beforeCalls).toBe(1);
    expect(frameQueue.size).toBe(1);

    // 跑完该帧后队列清空，后续再触发 resize 可重新合帧排入。
    for (const cb of [...frameQueue.values()]) {
      frameQueue.clear();
      cb(performance.now());
    }
    window.dispatchEvent(new Event("resize"));
    expect(frameQueue.size).toBe(1);
  });

  it("BrowserContent 不再各自向 window 注册 resize 监听", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));

    const f = browserSettingsFixture();
    const app = createApplication(f.services);
    await app.ready;
    f.events.sessions.emit({ ready: true, sessions: [hostSession("s1")], sideChats: [] });
    app.workspace.selectSession("s1");
    const registry = createFeatureRegistry();
    const features = createFeatureHost(registry, app);
    const shell = createShell(app, features);
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    cleanup.push(async () => {
      await act(async () => root.unmount());
      shell.dispose();
      features.dispose();
      registry.dispose();
      app.dispose();
    });

    const tab1 = app.browserRuntime.openUserTab("s1", "https://one.test")!;
    const tab2 = app.browserRuntime.openUserTab("s1", "https://two.test")!;

    const addSpy = vi.spyOn(window, "addEventListener");
    await act(async () =>
      root.render(
        h(
          ApplicationProvider,
          { application: app },
          h(
            CoreMessagesProvider,
            { messages: app.foundation.messages },
            h(
              ShellProvider,
              { shell },
              h(
                TooltipProvider,
                null,
                h("div", null, h(BrowserContent, { id: tab1.id, visible: true }), h(BrowserContent, { id: tab2.id, visible: false })),
              ),
            ),
          ),
        ),
      ),
    );

    const resizeCalls = addSpy.mock.calls.filter(([type]) => type === "resize");
    expect(resizeCalls).toHaveLength(0);
  });

  it("syncGeometry 跳过 parked 宿主、仅读一次页面表面样式、严格先读后写并按脏值跳过无变化写入", async () => {
    const services = applicationFixture().services.browserRuntime;
    const runtime = createBrowser(services, {
      available: () => true,
      retained: () => true,
      currentSession: () => "a",
      title: () => "A",
      t: (key) => key,
    });
    cleanup.push(() => runtime.dispose());

    const layer = document.createElement("div");
    const pageSurface = document.createElement("div");
    pageSurface.className = "app-shell-page-surface";
    pageSurface.style.borderRadius = "12px";

    const hostVisible1 = document.createElement("div");
    const hostVisible2 = document.createElement("div");
    const hiddenWrap = document.createElement("div");
    hiddenWrap.hidden = true;
    hiddenWrap.inert = true;
    const hostParked = document.createElement("div");
    hiddenWrap.append(hostParked);
    pageSurface.append(hostVisible1, hostVisible2, hiddenWrap);
    document.body.append(layer, pageSurface);

    runtime.connect(() => () => {});
    runtime.setLayer(layer);
    await flush();
    runtime.manageLayout(true);

    const tab1 = runtime.openUserTab("a", "https://one.test")!;
    const tab2 = runtime.openUserTab("a", "https://two.test")!;
    const tabParked = runtime.openUserTab("a", "https://parked.test")!;
    const tabUnregistered = runtime.openUserTab("a", "https://unreg.test")!;

    let v1Left = 100;
    let v2Left = 520;
    const ops: string[] = [];

    hostVisible1.getBoundingClientRect = vi.fn(() => {
      ops.push("read:host1");
      return rect(v1Left, 40, 400, 600);
    });
    hostVisible2.getBoundingClientRect = vi.fn(() => {
      ops.push("read:host2");
      return rect(v2Left, 40, 400, 600);
    });
    const parkedRectSpy = vi.fn(() => {
      ops.push("read:parked");
      return rect(0, 0, 400, 600);
    });
    hostParked.getBoundingClientRect = parkedRectSpy;
    const pageRectSpy = vi.fn(() => {
      ops.push("read:page");
      return rect(60, 20, 960, 720);
    });
    pageSurface.getBoundingClientRect = pageRectSpy;

    const realGetComputedStyle = window.getComputedStyle.bind(window);
    const computedSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === pageSurface) ops.push("read:computedPage");
      return realGetComputedStyle(el, pseudo);
    });

    const release1 = runtime.registerHost(tab1.id, hostVisible1);
    const release2 = runtime.registerHost(tab2.id, hostVisible2);
    const releaseParked = runtime.registerHost(tabParked.id, hostParked);
    cleanup.push(release1, release2, releaseParked);
    expect(tabUnregistered.id).toBeTruthy();

    // 监视所有 Guest 容器上的样式写入，验证读写严格分两阶段 + 脏值去重。
    const containers = [...layer.querySelectorAll<HTMLElement>(".react-browser-surface")];
    expect(containers).toHaveLength(4);
    for (const [idx, container] of containers.entries()) {
      const realStyle = container.style;
      const styleProxy = new Proxy(realStyle, {
        set(target, prop, value) {
          ops.push(`write:${String(prop)}:${idx}`);
          return Reflect.set(target, prop, value);
        },
      });
      Object.defineProperty(container, "style", {
        configurable: true,
        get: () => styleProxy,
      });
    }

    // 1. 变化一次几何后触发 syncGeometryNow：
    ops.length = 0;
    parkedRectSpy.mockClear();
    pageRectSpy.mockClear();
    computedSpy.mockClear();
    v1Left = 120;
    v2Left = 540;
    runtime.syncGeometryNow();

    // parked 宿主不触发 getBoundingClientRect
    expect(parkedRectSpy).not.toHaveBeenCalled();
    // 页面表面 rect 与 getComputedStyle 跨多可见宿主最多各读 1 次
    expect(pageRectSpy).toHaveBeenCalledTimes(1);
    expect(computedSpy.mock.calls.filter(([el]) => el === pageSurface)).toHaveLength(1);

    // 严格先读后写：最后一次 read 必须早于第一次 write
    const lastRead = ops.reduce((acc, item, i) => (item.startsWith("read:") ? i : acc), -1);
    const firstWrite = ops.findIndex((item) => item.startsWith("write:"));
    expect(lastRead).toBeGreaterThanOrEqual(0);
    expect(firstWrite).toBeGreaterThan(lastRead);

    // 2. 几何未变化时再次同步：写入阶段 0 次重复写样式
    ops.length = 0;
    runtime.syncGeometryNow();
    expect(ops.filter((item) => item.startsWith("write:"))).toHaveLength(0);
  });

  it("非 layoutManaged 模式下对 parked 标签完全跳过 closest / getBoundingClientRect / getComputedStyle", async () => {
    const services = applicationFixture().services.browserRuntime;
    let current = "other";
    const runtime = createBrowser(services, {
      available: () => true,
      retained: () => true,
      currentSession: () => current,
      title: () => "A",
      t: (key) => key,
    });
    cleanup.push(() => runtime.dispose());

    const layer = document.createElement("div");
    const anchor = document.createElement("div");
    document.body.append(layer, anchor);
    runtime.connect(() => () => {});
    runtime.setLayer(layer);
    await flush();
    runtime.setHost(anchor, true);

    runtime.openUserTab("a", "https://parked.test");

    const closestSpy = vi.spyOn(anchor, "closest");
    const rectSpy = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(rect(100, 50, 500, 400));
    const computedSpy = vi.spyOn(window, "getComputedStyle");

    runtime.syncGeometryNow();
    expect(closestSpy).not.toHaveBeenCalled();
    expect(rectSpy).not.toHaveBeenCalled();
    expect(computedSpy).not.toHaveBeenCalled();

    // 切回会话 'a' 变为可见后才读取宿主几何
    current = "a";
    runtime.syncGeometryNow();
    expect(rectSpy).toHaveBeenCalledTimes(1);
  });
});

describe("GeneralSettings 剥离 3.6 MB 静态许可文本并分段渲染", () => {
  const rootDir = resolve(import.meta.dirname, "..");

  it("GeneralSettings 源码不再静态 ?raw 导入开源许可文本，client.js 构建产物不含 3.6 MB 声明正文", () => {
    const source = readFileSync(
      join(rootDir, "packages/client/app/src/client/components/react/settings/GeneralSettings.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/third-party-notices\.txt\?raw|mpl-2\.0\.txt\?raw/);
    expect(source).not.toMatch(/const\s+noticeDocument\s*=/);

    const builtBundle = join(rootDir, "packages/client/app/lib/client.js");
    if (existsSync(builtBundle)) {
      const bundleText = readFileSync(builtBundle, "utf8");
      expect(bundleText).not.toContain(
        "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE",
      );
    }
  });

  it("Electron 主进程静态文档路由支持提供 /assets/licenses/*.txt", async () => {
    const dist = mkdtempSync(join(tmpdir(), "ftai-licenses-"));
    mkdirSync(join(dist, "assets", "licenses"), { recursive: true });
    writeFileSync(join(dist, "assets", "licenses", "third-party-notices.txt"), "NOTICE BODY");

    expect(isWebDocumentPath("/assets/licenses/third-party-notices.txt")).toBe(true);
    const response = await serveWebDocument(
      new Request("ftai-app://app/assets/licenses/third-party-notices.txt"),
      dist,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("NOTICE BODY");
  });

  it("splitLicenseDocumentChunks 能将真实 3.6 MB 许可文档切分为多个有界分片", () => {
    const mpl = readFileSync(
      join(rootDir, "packages/client/app/src/client/assets/licenses/mpl-2.0.txt"),
      "utf8",
    );
    const notices = readFileSync(
      join(rootDir, "packages/client/app/src/client/assets/licenses/third-party-notices.txt"),
      "utf8",
    );
    const chunks = splitLicenseDocumentChunks("UPSTREAM HEADER", mpl, notices);
    expect(chunks.length).toBeGreaterThan(50);
    expect(chunks[0]).toBe("UPSTREAM HEADER");
    expect(chunks.join("\n")).toContain("Mozilla Public License Version 2.0");
    expect(chunks.join("\n")).toContain(
      "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE",
    );
    // 单个分片体积受控，避免一次性向单个 DOM 节点塞入数兆字节
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(25_000);
  });

  it("常规设置主页不预加载许可文本；打开许可详情后按需加载并经 IntersectionObserver 渐进分段渲染", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", {});
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));

    const observerCallbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          observerCallbacks.push(callback);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );

    const largeThirdParty = [
      "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE",
      ...Array.from({ length: 40 }, (_, i) =>
        `The following software may be included in this product: pkg-${i} (1.0.0).\n` +
        `${"License text line for chunking verification.\n".repeat(120)}`,
      ),
    ].join("\n\n---\n\n");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/assets/licenses/mpl-2.0.txt")) {
        return new Response("Mozilla Public License Version 2.0\nFull text.", { status: 200 });
      }
      if (url.endsWith("/assets/licenses/third-party-notices.txt")) {
        return new Response(largeThirdParty, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const f = await settingsFixture();
    const registry = createFeatureRegistry();
    const features = createFeatureHost(registry, f.app);
    const shell = createShell(f.app, features);
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    const render = async (child: ReactNode) => {
      await act(async () =>
        root.render(
          h(
            StrictMode,
            null,
            h(
              ApplicationProvider,
              { application: f.app },
              h(
                CoreMessagesProvider,
                { messages: f.app.foundation.messages },
                h(ShellProvider, { shell }, h(TooltipProvider, null, child)),
              ),
            ),
          ),
        ),
      );
    };
    cleanup.push(async () => {
      await act(async () => root.unmount());
      shell.dispose();
      features.dispose();
      registry.dispose();
      f.app.dispose();
    });

    await act(async () => shell.openSettings("general"));
    await render(h(GeneralSettings));

    // 主页未进入许可详情前不发起 fetch
    expect(fetchMock).not.toHaveBeenCalled();

    // 打开许可详情页后按需拉取两份许可文本
    await act(async () => shell.setSettingsDetail("licenses"));
    await act(async () => {
      await flush();
    });

    const requestedUrls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(requestedUrls.some((u) => u.endsWith("/assets/licenses/mpl-2.0.txt"))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith("/assets/licenses/third-party-notices.txt"))).toBe(true);

    // 初始仅挂载首批 4 个分片 + 底部哨兵，不会一次性挂载全部 10+ 个分片
    const initialChunks = el.querySelectorAll("[data-license-chunk]");
    expect(initialChunks.length).toBe(4);
    expect(el.querySelector("[data-license-sentinel]")).not.toBeNull();
    expect(el.querySelector("pre")?.textContent).toContain("Mozilla Public License Version 2.0");

    // 模拟滚动触发哨兵相交：渐进追加下一批分片
    await act(async () => {
      const cb = observerCallbacks.at(-1)!;
      cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    const afterScrollChunks = el.querySelectorAll("[data-license-chunk]");
    expect(afterScrollChunks.length).toBe(8);
  });
});
