import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

/**
 * 启动流程里的宿主默认安装。
 * 用注入测试执行真实的主进程入口（与 browser-external-feature-flag 同一做法）：各管理器换成记录调用顺序的替身，
 * 比结构测试多锁住两件事——「确保就绪」排在窗口创建之后、且启动流程不等它完成。
 */
const require = createRequire(import.meta.url);

type Platform = "darwin" | "linux";

function run({ flag, platform }: { flag: boolean; platform: Platform }) {
  const log: string[] = [];
  const ready: (() => unknown)[] = [];
  // 一直不完成的「确保就绪」：用来证明启动流程不等它
  const ensure = vi.fn(() => { log.push("ensure"); return new Promise(() => {}); });
  const removeLegacyProbe = vi.fn(async () => { log.push("removeLegacyProbe"); });
  const hostOptions = vi.fn();
  class HostManager {
    constructor(options: unknown) { hostOptions(options); }
    ensure = ensure;
    removeLegacyProbe = removeLegacyProbe;
  }
  const external = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setNativeHost: vi.fn() };
  const serverOptions = vi.fn();
  const Server = vi.fn(function (options: unknown) { serverOptions(options); return external; });
  const register = vi.fn();
  const manager = (name: string) => class {
    getMainWindow() { return null; }
    setupMenu() { log.push(`${name}.setupMenu`); }
    register() {}
    createMainWindow() { log.push("createMainWindow"); }
    createTray() { log.push("createTray"); }
    setQuitting() {}
    showMainWindow() {}
    handleDeepLink() {}
    install() {}
    start() { return Promise.resolve(); }
  };
  const mocks: Record<string, unknown> = {
    electron: { app: {
      getAppPath: () => "/repo/dist-electron/main", isPackaged: false, commandLine: { appendSwitch: vi.fn() },
      requestSingleInstanceLock: () => true, on: vi.fn(), getVersion: () => "test", isReady: () => true,
      whenReady: () => ({ then: (fn: () => unknown) => { ready.push(fn); } }),
    } },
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
  new Function("require", "exports", "__FTAI_BROWSER_EXTENSION__", "__FTAI_BROWSER_CHANNEL__", "__dirname", "process", js)(
    (name: string) => mocks[name] ?? (name.startsWith("node:") ? require(name) : new Proxy({}, { get: () => vi.fn(() => ({})) })),
    {}, flag, "dev", "/repo/dist-electron/main", { platform, env: {}, argv: [], on: vi.fn() },
  );
  return {
    log, ensure, removeLegacyProbe, hostOptions, external, serverOptions, register,
    /** 触发 app.whenReady 之后的启动流程。 */
    start: () => { for (const fn of ready) fn(); },
  };
}

describe("启动时的宿主默认安装", () => {
  it("扩展开关打开（macOS）：窗口创建之后在后台确保宿主就绪并清理旧探针", async () => {
    const f = run({ flag: true, platform: "darwin" });
    f.start();

    await vi.waitFor(() => expect(f.ensure).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.removeLegacyProbe).toHaveBeenCalledOnce());
    expect(f.log.indexOf("createMainWindow")).toBeGreaterThanOrEqual(0);
    expect(f.log.indexOf("createMainWindow")).toBeLessThan(f.log.indexOf("ensure"));
    expect(f.log.indexOf("createMainWindow")).toBeLessThan(f.log.indexOf("removeLegacyProbe"));
  });

  it("不阻塞启动：确保就绪一直没完成，窗口与托盘照常创建", async () => {
    const f = run({ flag: true, platform: "darwin" });
    f.start();

    await vi.waitFor(() => expect(f.ensure).toHaveBeenCalledOnce());
    expect(f.log).toEqual(expect.arrayContaining(["createMainWindow", "createTray"]));
  });

  it("宿主状态经安装器的回调转给外部浏览器服务，随连接状态一起推送", () => {
    const f = run({ flag: true, platform: "darwin" });
    const options = f.hostOptions.mock.calls[0]?.[0] as { onStatus?: (status: unknown) => void } | undefined;
    expect(options).toMatchObject({ channel: "dev", sourceBinary: "/repo/binaries/ftai-browser-host", platform: "darwin" });
    expect(options?.onStatus).toBeTypeOf("function");

    options!.onStatus!({ state: "failed", code: "host_install_failed" });

    expect(f.external.setNativeHost).toHaveBeenCalledWith({ state: "failed", code: "host_install_failed" });
  });

  it("扩展开关关闭（正式版）：不建安装器，不确保就绪，也不清理任何清单", async () => {
    const f = run({ flag: false, platform: "darwin" });
    f.start();
    await Promise.resolve();

    expect(f.hostOptions).not.toHaveBeenCalled();
    expect(f.ensure).not.toHaveBeenCalled();
    expect(f.removeLegacyProbe).not.toHaveBeenCalled();
    expect(f.log).toContain("createMainWindow");
  });

  it("非 macOS：不安装（设置页按「当前系统暂不支持」显示），外部浏览器服务标记为不支持", async () => {
    const f = run({ flag: true, platform: "linux" });
    f.start();
    await Promise.resolve(); await Promise.resolve();

    expect(f.ensure).not.toHaveBeenCalled();
    expect(f.serverOptions).toHaveBeenCalledWith(expect.objectContaining({ supported: false }));
    expect(f.log).toContain("createMainWindow");
  });
});
