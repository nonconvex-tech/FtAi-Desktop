/**
 * 托盘菜单的跨进程契约：同时加载渲染进程的菜单服务（`appMenuService`）与主进程的托盘（`TrayManager` + `registerTrayIpc`），
 * 用一座假的 preload 桥（`window.electronAPI` 的 invoke / on）把两边接起来。
 *
 * - 渲染进程整份同步的内容（插件块、「运行中」、最近会话与文案）经 `trayIpc.syncMenu` 到主进程，建出对应的菜单；
 * - 主进程点了插件一块里的普通项，经 `trayIpc.sectionItem` 推回渲染进程；点了会话项或「运行中」的一条，主窗口被调出，
 *   经 `trayIpc.openSession` 推回渲染进程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrayMenuSection, TraySession } from "@shared/ipc/tray";
import { electron, electronTray, fakeMainWindow, fakeTray } from "./helpers/electron-tray";

vi.mock("electron", async () => (await import("./helpers/electron-tray")).electron);
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { TrayManager } = await import("../apps/electron/main/tray-manager");
const { registerTrayIpc } = await import("../apps/electron/main/ipc/tray.ipc");
const { appMenuService } = await import("@/services/app-menu.service");
const { bindServiceMessages } = await import("@/i18n");
const { createMessages } = await import("@/i18n/core");

const RECENT: TraySession[] = [{ id: "r1", title: "最近 1", project: "项目 A" }];
const RUNNING: TraySession[] = [
  { id: "s1", title: "整理周报", project: "项目 A" },
  { id: "s2", title: "修复登录", project: "无项目" },
];
const SECTION: TrayMenuSection = {
  id: "feature:computer-use",
  label: "电脑操控",
  icons: [],
  items: [
    { kind: "action", id: 'stop:s1/"<&>"', label: "停止使用 计算器", enabled: true },
    { kind: "session", sessionId: "s1", label: "打开对话：整理周报" },
  ],
  emptyLabel: "没有进行中的操控",
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
});

let win: ReturnType<typeof fakeMainWindow>;
let received: unknown[];
let messages: ReturnType<typeof createMessages>;

beforeEach(() => {
  electronTray.reset();
  win = fakeMainWindow();
  registerTrayIpc(new TrayManager({ getMainWindow: () => win as never, onQuit: vi.fn() }));
  received = [];
  // 假的 preload 桥：invoke 交给主进程注册的处理器，on 收主进程经 webContents.send 推来的事件。
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  win.webContents.send.mockImplementation((channel: string, ...payload: unknown[]) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload[0]);
  });
  vi.stubGlobal("window", {
    electronAPI: {
      platform: "darwin",
      async invoke(channel: string, payload?: unknown) {
        received.push(payload);
        const handler = electronTray.handlers.get(channel);
        if (!handler) throw new Error(`unregistered channel ${channel}`);
        return handler({}, payload);
      },
      on(channel: string, listener: (payload: unknown) => void) {
        let set = listeners.get(channel);
        if (!set) listeners.set(channel, (set = new Set()));
        set.add(listener);
        return () => {
          set!.delete(listener);
        };
      },
      getZoomFactor: () => 1,
      setZoomFactor: () => {},
      getPathForFile: () => "",
    },
  });
  messages = createMessages("zh-CN");
  const release = bindServiceMessages(messages);
  cleanups.push(() => {
    release();
    messages.dispose();
  });
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
});

const indexOf = (label: string) => {
  const index = electronTray.template.findIndex((item) => item.label === label);
  expect(index, `菜单里要有「${label}」：${electronTray.template.map((item) => item.label ?? "---").join(" | ")}`).toBeGreaterThanOrEqual(0);
  return index;
};

describe("托盘菜单的跨进程契约", () => {
  it("渲染进程整份同步的内容到了主进程：插件块、「运行中」、最近对话都画出来，「运行中」是当前语言的文案", async () => {
    await appMenuService.syncTray(RECENT, { running: RUNNING, sections: [SECTION] });
    expect(received.at(-1)).toMatchObject({ sessions: RECENT, running: RUNNING, sections: [SECTION], labels: { running: "运行中" } });
    expect(indexOf("电脑操控")).toBe(0);
    expect(electronTray.template[indexOf("电脑操控")].submenu.map((item: any) => item.label)).toEqual(["停止使用 计算器", "打开对话：整理周报"]);
    expect(indexOf("运行中")).toBeLessThan(indexOf(messages.t("tray.recent")));
    indexOf("整理周报");
    indexOf("修复登录");
  });

  it("插件块带 active：主进程在 macOS 菜单栏图标旁画进行中的圆点；不再带时换回原图标", async () => {
    Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
    const base = fakeTray.setImage.mock.calls.length;

    await appMenuService.syncTray(RECENT, { running: [], sections: [{ ...SECTION, active: true }] });
    expect(received.at(-1)).toMatchObject({ sections: [{ id: SECTION.id, active: true }] });
    expect(fakeTray.setImage).toHaveBeenCalledTimes(base + 1);
    const dotted = fakeTray.setImage.mock.calls.at(-1)?.[0];
    expect(dotted, "换成带圆点的合成图标").not.toBe(vi.mocked(electron.Tray).mock.calls.at(-1)?.[0]);
    expect(dotted?.isTemplateImage(), "仍是模板图").toBe(true);

    await appMenuService.syncTray(RECENT, { running: [], sections: [SECTION] });
    expect(fakeTray.setImage).toHaveBeenCalledTimes(base + 2);
    expect(fakeTray.setImage.mock.calls.at(-1)?.[0], "换回原图标").toBe(vi.mocked(electron.Tray).mock.calls.at(-1)?.[0]);
  });

  it("切换到英文：「运行中」标题换成英文文案，不用重启", async () => {
    await appMenuService.syncTray(RECENT, { running: RUNNING, sections: [] });
    indexOf("运行中");
    messages.apply("en-US");
    await appMenuService.syncTray(RECENT, { running: RUNNING, sections: [] });
    const running = (received.at(-1) as { labels: { running: string } }).labels.running;
    expect(running).toBe("Running");
    indexOf("Running");
    expect(electronTray.template.some((item) => item.label === "运行中")).toBe(false);
  });

  it("主进程点了插件一块里的一项：渲染进程按契约收到块 id 与项 id；退订后不再收到", async () => {
    const handler = vi.fn();
    const unlisten = appMenuService.onTraySectionItem(handler);
    await appMenuService.syncTray(RECENT, { running: [], sections: [SECTION] });
    const item = electronTray.template[indexOf("电脑操控")].submenu[0];
    item.click();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ sectionId: "feature:computer-use", itemId: 'stop:s1/"<&>"' });
    unlisten();
    item.click();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("主进程点了插件一块里的会话项：主窗口被调出，渲染进程收到打开那个会话，不收到插件的点击", async () => {
    const opened = vi.fn();
    const clicked = vi.fn();
    cleanups.push(appMenuService.onTraySessionOpen(opened));
    cleanups.push(appMenuService.onTraySectionItem(clicked));
    await appMenuService.syncTray(RECENT, { running: [], sections: [SECTION] });
    electronTray.template[indexOf("电脑操控")].submenu[1].click();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(opened).toHaveBeenCalledWith("s1");
    expect(clicked).not.toHaveBeenCalled();
  });

  it("主进程点了「运行中」的一条：渲染进程收到打开那个会话", async () => {
    const handler = vi.fn();
    cleanups.push(appMenuService.onTraySessionOpen(handler));
    await appMenuService.syncTray(RECENT, { running: RUNNING, sections: [] });
    electronTray.template[indexOf("修复登录")].click();
    expect(handler).toHaveBeenCalledWith("s2");
  });
});
