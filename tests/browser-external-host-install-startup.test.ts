import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

/**
 * 主进程入口里的 Chrome 扩展：入口不按构建开关决定建不建 socket 服务与本机组件安装器。启动时只建一个
 * `ExternalBrowserFeature`（关着），它自己注册外部浏览器的通道；开不开由渲染进程订阅到管理端开关后经 setEnabled 决定，
 * 本机组件的准备随「开」在后台做（tests/browser-extension-availability-main.test.ts），所以总在窗口加载之后、不阻塞启动。
 * 退出时停掉它。
 *
 * 用注入测试执行真实的主进程入口：各管理器换成记录调用的替身，构建常量作为参数传入。
 */
const require = createRequire(import.meta.url);

type Platform = "darwin" | "linux";

function run({ platform, packaged = false, env = {} }: { platform: Platform; packaged?: boolean; env?: Record<string, string> }) {
  const log: string[] = [];
  const ready: (() => unknown)[] = [];
  const quit: (() => unknown)[] = [];
  const featureOptions = vi.fn();
  const instances: { setEnabled: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
  class Feature {
    setEnabled = vi.fn(async () => {});
    stop = vi.fn(async () => {});
    constructor(options: unknown) { featureOptions(options); instances.push(this); }
  }
  const Server = vi.fn();
  const HostManager = vi.fn();
  const register = vi.fn();
  const manager = (name: string) => class {
    getMainWindow() { return null; }
    setupMenu() { log.push(`${name}.setupMenu`); }
    register() {}
    createMainWindow() { log.push("createMainWindow"); }
    createTray() { log.push("createTray"); }
    setQuitting() {}
    // 退出流程（finishQuit）会收起托盘、断开宿主
    destroy() {}
    disconnect() {}
    showMainWindow() {}
    handleDeepLink() {}
    install() {}
    start() { return Promise.resolve(); }
  };
  const mocks: Record<string, unknown> = {
    electron: { app: {
      getAppPath: () => "/repo/dist-electron/main", isPackaged: packaged, commandLine: { appendSwitch: vi.fn() },
      requestSingleInstanceLock: () => true, getVersion: () => "0.15.0", isReady: () => true,
      on: vi.fn((event: string, handler: () => unknown) => { if (event === "before-quit") quit.push(handler); }),
      whenReady: () => ({ then: (fn: () => unknown) => { ready.push(fn); } }),
    } },
    "./browser/external/feature": { ExternalBrowserFeature: Feature },
    "./browser/external/server": { ExternalBrowserServer: Server },
    "./browser/external/host-install": { NativeHostManager: HostManager },
    "./ipc": { registerAllIpc: register },
    "./icon-utils": { resolveAppIconPath: () => undefined },
    "./sentry": { initMainSentry: vi.fn() },
  };
  for (const [file, name] of [["window-manager", "WindowManager"], ["protocol", "ProtocolManager"], ["tray-manager", "TrayManager"], ["menu-manager", "MenuManager"], ["updater/updater-manager", "UpdaterManager"], ["host/host-manager", "HostManager"]]) {
    mocks[`./${file}`] = { [name]: manager(name) };
  }
  (mocks["./protocol"] as Record<string, unknown>).registerPrivilegedSchemes = vi.fn();
  const file = "apps/electron/main/index.ts";
  const js = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function(
    "require", "exports",
    "__FTAI_BROWSER_CHANNEL__", "__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__", "__FTAI_BROWSER_EXTENSION_VERSION__",
    "__dirname", "process", js,
  )(
    (name: string) => mocks[name] ?? (name.startsWith("node:") ? require(name) : new Proxy({}, { get: () => vi.fn(() => ({})) })),
    {}, "dev", "https://download.example.com/browser-extension", "1.2.3",
    "/repo/dist-electron/main", { platform, env, argv: [], on: vi.fn(), resourcesPath: "/App/Contents/Resources" },
  );
  return {
    log, featureOptions, instances, Server, HostManager, register,
    /** 触发 app.whenReady 之后的启动流程。 */
    start: () => { for (const fn of ready) fn(); },
    quit: () => { for (const fn of quit) fn(); },
  };
}

describe("主进程入口的 Chrome 扩展", () => {
  it("建一个功能对象：socket、档位、随包宿主程序、下载目录与配套版本都从入口给出", () => {
    const f = run({ platform: "darwin", env: { FTAI_HOME: "/walk/ftai" } });
    expect(f.featureOptions).toHaveBeenCalledOnce();
    expect(f.featureOptions.mock.calls[0][0]).toMatchObject({
      socketPath: "/walk/ftai/browser-host.sock",
      appVersion: "0.15.0",
      platform: "darwin",
      channel: "dev",
      hostBinary: "/repo/binaries/ftai-browser-host",
      downloadUrl: "https://download.example.com/browser-extension",
      extensionVersion: "1.2.3",
    });
  });

  it("打包版的宿主程序取 Resources/binaries 里随包的那份", () => {
    const f = run({ platform: "darwin", packaged: true });
    expect(f.featureOptions.mock.calls[0][0]).toMatchObject({ hostBinary: "/App/Contents/Resources/binaries/ftai-browser-host" });
  });

  it("IPC 照常注册，但不经 registerAllIpc 交出功能对象（它自己注册外部浏览器的通道）；入口也不再建 socket 服务与本机组件安装器", () => {
    const f = run({ platform: "darwin" });
    f.start();
    expect(f.register).toHaveBeenCalledOnce();
    expect(f.register.mock.calls[0]).not.toContain(f.instances[0]);
    expect(f.Server).not.toHaveBeenCalled();
    expect(f.HostManager).not.toHaveBeenCalled();
  });

  it("启动时不开：等渲染进程拿到管理端开关再说；窗口与托盘照常创建", async () => {
    const f = run({ platform: "darwin" });
    f.start();
    await Promise.resolve();
    expect(f.instances[0].setEnabled).not.toHaveBeenCalled();
    expect(f.log).toEqual(expect.arrayContaining(["createMainWindow", "createTray"]));
  });

  it("非 macOS 同样只建功能对象（开着时由它报「当前系统暂不支持」）", () => {
    const f = run({ platform: "linux" });
    expect(f.featureOptions.mock.calls[0][0]).toMatchObject({ platform: "linux" });
    expect(f.HostManager).not.toHaveBeenCalled();
  });

  it("退出（before-quit）时停掉它", () => {
    const f = run({ platform: "darwin" });
    f.quit();
    expect(f.instances[0].stop).toHaveBeenCalled();
  });
});
