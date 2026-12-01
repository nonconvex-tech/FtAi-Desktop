import { vi } from "vitest";

/**
 * 主进程托盘菜单测试用的 electron 替身。
 *
 * 用法：测试文件里 `vi.mock("electron", async () => (await import("./helpers/electron-tray")).electron)`，
 * 再从这里取 `electronTray` 读状态：`ipcMain.handle` 注册的处理器、最近一次 `setContextMenu` 的菜单模板
 * （`Menu.buildFromTemplate` 原样返回模板），以及 `nativeImage` 各个工厂建出的图像。
 * 图像替身不解码像素（像素合成在 `tray-bitmap` 里按纯函数测），只照 Electron 给出尺寸与模板标记：
 * `createFromDataURL` 收到不是带内容的 `data:image/` 地址时返回空图像；`createFromBitmap` 按 `width`、`height`
 * 与 `scaleFactor` 给出以点计的尺寸，缓冲区大小对不上时抛错（同 Electron）。
 */
export interface FakeImage {
  readonly source: string;
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  getAspectRatio(): number;
  getScaleFactors(): number[];
  resize(options: { width?: number; height?: number }): FakeImage;
  crop(rect: unknown): FakeImage;
  toBitmap(): Buffer;
  toPNG(): Buffer;
  toDataURL(): string;
  setTemplateImage(value: boolean): void;
  isTemplateImage(): boolean;
  addRepresentation(options: unknown): void;
}

function fakeImage(source: string, empty = false, size = { width: 32, height: 32 }): FakeImage {
  let template = false;
  const image: FakeImage = {
    source,
    isEmpty: () => empty,
    getSize: () => (empty ? { width: 0, height: 0 } : size),
    getAspectRatio: () => 1,
    getScaleFactors: () => [1, 2],
    resize: (options) => fakeImage(source, empty, { width: options.width ?? size.width, height: options.height ?? size.height }),
    crop: () => fakeImage(source, empty, size),
    toBitmap: () => Buffer.alloc(empty ? 0 : size.width * size.height * 4),
    toPNG: () => Buffer.alloc(empty ? 0 : 8),
    toDataURL: () => (empty ? "data:image/png;base64," : source),
    setTemplateImage: (value) => {
      template = value;
    },
    isTemplateImage: () => template,
    addRepresentation: () => {},
  };
  return image;
}

export const electronTray = {
  handlers: new Map<string, Function>(),
  template: [] as any[],
  trayListeners: new Map<string, Function>(),
  reset() {
    this.handlers.clear();
    this.template = [];
    this.trayListeners.clear();
    tray.setImage.mockClear();
    electron.Tray.mockClear();
    electron.nativeImage.createFromDataURL.mockClear();
  },
};

const tray = {
  setToolTip: vi.fn(),
  setContextMenu: vi.fn((menu: any[]) => {
    electronTray.template = menu;
  }),
  on: vi.fn((event: string, listener: Function) => {
    electronTray.trayListeners.set(event, listener);
  }),
  popUpContextMenu: vi.fn(),
  setImage: vi.fn((_image: FakeImage) => {}),
  destroy: vi.fn(),
  isDestroyed: vi.fn(() => false),
};

/** 托盘实例替身：测试读它的 setImage 调用。 */
export const fakeTray = tray;

export const electron = {
  app: { getAppPath: vi.fn(() => "/mock/app"), getVersion: vi.fn(() => "0.9.0"), quit: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      electronTray.handlers.set(channel, handler);
    }),
  },
  nativeImage: {
    createFromPath: vi.fn((path: string) => fakeImage(path, false, { width: 36, height: 36 })),
    createEmpty: vi.fn(() => fakeImage("empty", true)),
    createFromDataURL: vi.fn((url: string) => fakeImage(url, !/^data:image\/[^,]*,./.test(url))),
    createFromBuffer: vi.fn(() => fakeImage("buffer")),
    createFromBitmap: vi.fn((buffer: Buffer, options: { width: number; height: number; scaleFactor?: number }) => {
      if (buffer.length !== options.width * options.height * 4) throw new Error("invalid buffer size");
      const scale = options.scaleFactor ?? 1;
      return fakeImage("bitmap", false, { width: options.width / scale, height: options.height / scale });
    }),
  },
  Tray: vi.fn().mockImplementation(function () {
    return tray;
  }),
  Menu: { buildFromTemplate: vi.fn((template: any[]) => template) },
  shell: { openExternal: vi.fn() },
};

/** 主窗口替身：记下显示、聚焦与推给渲染进程的事件。 */
export function fakeMainWindow() {
  return {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    webContents: {
      send: vi.fn((_channel: string, ..._payload: unknown[]) => {}),
      isDestroyed: vi.fn(() => false),
    },
  };
}
