import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { auxWindowIpc } from "@shared/ipc/aux-window";
import { invokeHandlerData } from "./helpers/ipc-main";

const handlers = new Map<string, Function>();

vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: Function) => handlers.set(channel, handler) },
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: vi.fn() },
}));

import { AuxWindows } from "../apps/electron/main/aux-windows";
import { registerAuxWindowIpc } from "../apps/electron/main/ipc/aux-window.ipc";

const NAME = "ftai-aux:feature:watchlist:mini";

/** 主窗口替身：webContents 是事件源，测试里手动触发 did-create-window 让它认领小窗。 */
function setup() {
  const contents = Object.assign(new EventEmitter(), { setBackgroundThrottling: vi.fn() });
  const host = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  new AuxWindows(host as never);
  const child = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() }),
    isDestroyed: () => false,
    close: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setSkipTaskbar: vi.fn(),
    setMinimizable: vi.fn(),
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  });
  contents.emit("did-create-window", child, { frameName: NAME });
  return { contents, child };
}

function setPlatform(platform: NodeJS.Platform) {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

registerAuxWindowIpc();
const setAlwaysOnTop = (sender: unknown, name: string, alwaysOnTop: boolean) =>
  invokeHandlerData(handlers, auxWindowIpc.setAlwaysOnTop, { name, alwaysOnTop }, { sender });

describe("aux window always on top", () => {
  afterEach(() => vi.restoreAllMocks());

  it("on Windows shows the taskbar button and allows minimize only while unpinned", async () => {
    setPlatform("win32");
    const { contents, child } = setup();
    await setAlwaysOnTop(contents, NAME, false);
    expect(child.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
    expect(child.setSkipTaskbar).toHaveBeenLastCalledWith(false);
    expect(child.setMinimizable).toHaveBeenLastCalledWith(true);
    await setAlwaysOnTop(contents, NAME, true);
    expect(child.setAlwaysOnTop).toHaveBeenLastCalledWith(true);
    expect(child.setSkipTaskbar).toHaveBeenLastCalledWith(true);
    expect(child.setMinimizable).toHaveBeenLastCalledWith(false);
  });

  it("on macOS only toggles the level", async () => {
    setPlatform("darwin");
    const { contents, child } = setup();
    await setAlwaysOnTop(contents, NAME, false);
    expect(child.setAlwaysOnTop).toHaveBeenCalledWith(false);
    expect(child.setSkipTaskbar).not.toHaveBeenCalled();
    expect(child.setMinimizable).not.toHaveBeenCalled();
  });

  it("ignores other senders and unknown names", async () => {
    const { contents, child } = setup();
    await setAlwaysOnTop(child.webContents, NAME, false);
    await setAlwaysOnTop(contents, "ftai-aux:feature:other:mini", false);
    await invokeHandlerData(handlers, auxWindowIpc.focus, { name: NAME }, { sender: child.webContents });
    expect(child.setAlwaysOnTop).not.toHaveBeenCalled();
    expect(child.focus).not.toHaveBeenCalled();
  });

  it("focus restores, shows and focuses the aux window", async () => {
    const { contents, child } = setup();
    await invokeHandlerData(handlers, auxWindowIpc.focus, { name: NAME }, { sender: contents });
    expect(child.restore).toHaveBeenCalled();
    expect(child.show).toHaveBeenCalled();
    expect(child.focus).toHaveBeenCalled();
  });
});
