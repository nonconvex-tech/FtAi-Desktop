import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// 直接执行各构建入口的 define 表达式，避免另写一份开关算法、自己验证自己。
function buildFlag(file: string, command: "serve" | "build", value?: string) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  let expression: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "__FTAI_BROWSER_EXTENSION__") expression = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(expression, `${file} 必须注入同一个编译期常量`).toBeDefined();
  // client-app 的 Vite 配置按 env.mode 区分开发（pnpm dev:electron 的持续构建）与正式
  const env = { mode: command === "serve" ? "development" : "production" };
  const defined = new Function("process", "command", "env", `return (${expression!.getText(source)});`)({ env: value === undefined ? {} : { FTAI_BROWSER_EXTENSION: value } }, command, env);
  expect(typeof defined).toBe("string");
  return JSON.parse(defined);
}

describe("三端开关注入契约", () => {
  it.each([
    [undefined, true, false], ["1", true, true], ["0", false, false], ["other", true, false],
  ] as const)("FTAI_BROWSER_EXTENSION=%s 时开发=%s、正式=%s", (value, dev, prod) => {
    const actual = [buildFlag("scripts/dev/dev-electron.mjs", "serve", value), buildFlag("scripts/build/build-electron.mjs", "build", value), buildFlag("packages/client/app/vite.config.ts", "serve", value), buildFlag("packages/client/app/vite.config.ts", "build", value)];
    expect(actual).toEqual([dev, prod, dev, prod]);
  });
});

function executeModule(file: string, flag: boolean, mocks: Record<string, unknown>, processMock = {}) {
  const js = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: any = {};
  new Function("require", "exports", "__FTAI_BROWSER_EXTENSION__", "__dirname", "process", js)(
    (name: string) => mocks[name] ?? (name.startsWith("node:") ? require(name) : new Proxy({}, { get: () => vi.fn(() => ({})) })),
    exports, flag, "/repo/dist-electron/main", processMock,
  );
  return exports;
}

it("关闭时不创建或启动外部服务；开启时仍创建、启动并交给 IPC", async () => {
  for (const flag of [false, true]) {
    const ready: (() => void)[] = [];
    const start = vi.fn(async () => {}); const stop = vi.fn(async () => {});
    const external = { start, stop, setNativeHost: vi.fn() }; const ctor = vi.fn(function () { return external; }); const register = vi.fn();
    const hostOptions = vi.fn();
    // 安装器只有「确保就绪」与清理旧探针
    class HostManager {
      constructor(options: unknown) { hostOptions(options); }
      ensure() { return Promise.resolve({ state: "ready" }); }
      removeLegacyProbe() { return Promise.resolve(); }
    }
    class Manager {
      getMainWindow() { return null; }
      setupMenu() {} register() {} createMainWindow() {} createTray() {} install() {}
      start() { return Promise.resolve(); }
    }
    const mocks: Record<string, unknown> = {
      electron: { app: { getAppPath: () => "/repo/dist-electron/main", isPackaged: false, commandLine: { appendSwitch: vi.fn() }, requestSingleInstanceLock: () => true, on: vi.fn(), getVersion: () => "test", whenReady: () => ({ then: (fn: () => void) => ready.push(fn) }) } },
      "./browser/external/server": { ExternalBrowserServer: ctor }, "./ipc": { registerAllIpc: register },
      "./browser/external/host-install": { NativeHostManager: HostManager },
      "./icon-utils": { resolveAppIconPath: () => undefined }, "./sentry": { initMainSentry: vi.fn() },
    };
    for (const [file, name] of [["window-manager", "WindowManager"], ["protocol", "ProtocolManager"], ["tray-manager", "TrayManager"], ["menu-manager", "MenuManager"], ["updater/updater-manager", "UpdaterManager"], ["host/host-manager", "HostManager"]]) mocks[`./${file}`] = { [name]: Manager };
    (mocks["./protocol"] as Record<string, unknown>).registerPrivilegedSchemes = vi.fn();
    executeModule("apps/electron/main/index.ts", flag, mocks, { platform: "darwin", env: {}, argv: [], on: vi.fn() });
    ready.forEach(fn => fn()); await Promise.resolve();
    expect(ctor).toHaveBeenCalledTimes(flag ? 1 : 0); expect(start).toHaveBeenCalledTimes(flag ? 1 : 0);
    expect(register.mock.calls[0][5]).toBe(flag ? external : undefined);
    if (flag) expect(hostOptions).toHaveBeenCalledWith(expect.objectContaining({ sourceBinary: "/repo/binaries/ftai-browser-host" }));
  }
});

it("关闭时即使传入服务也不注册外部 IPC，其他 IPC 照常注册", () => {
  for (const flag of [false, true]) {
    const browser = vi.fn(); const window = vi.fn();
    const entry = executeModule("apps/electron/main/ipc/index.ts", flag, {
      "./browser-external.ipc": { registerBrowserExternalIpc: browser }, "./window.ipc": { registerWindowIpc: window },
    });
    const server = { getStatus: () => ({ state: "disconnected", channel: "dev" }) }; entry.registerAllIpc(() => null, undefined, undefined, undefined, undefined, server);
    expect(window).toHaveBeenCalledOnce(); expect(browser).toHaveBeenCalledTimes(flag ? 1 : 0);
  }
});

it("开启时把主进程定位到的扩展目录交给扩展 IPC（合并 main：安装引导）", () => {
  const browser = vi.fn();
  const resolveDirectory = vi.fn(() => "/repo/apps/browser-extension/dist/dev");
  const entry = executeModule("apps/electron/main/ipc/index.ts", true, {
    "./browser-external.ipc": { registerBrowserExternalIpc: browser },
    "../browser/external/extension-directory": { resolveExtensionDirectory: resolveDirectory },
  });
  const server = { getStatus: () => ({ state: "disconnected", channel: "dev" }) };
  const hostManager = {};
  entry.registerAllIpc(() => null, undefined, undefined, undefined, undefined, server, hostManager);
  // __dirname 在打包后指向 dist-electron/main，与连接程序定位仓库的方式一致
  expect(resolveDirectory).toHaveBeenCalledWith("dev", "/repo/dist-electron/main");
  expect(browser).toHaveBeenCalledWith(server, hostManager, { extensionDirectory: "/repo/apps/browser-extension/dist/dev" });
});

it('扩展开关不影响设置表：浏览器页始终在，Chrome 部分由页内按开关显示',async()=>{
  const {settingsPages}=await import('@/components/react/settings/settings-pages')
  const {coreSettingsAvailable}=await import('@/stores/react/settings-pages')
  for(const flag of [false,true]){
    const app={browserSettings:{services:{chromeEnabled:flag}}} as never
    const host={registry:{store:{getState:()=>({registrations:[]})}}} as never
    const pages=settingsPages(host,{t:(key:string)=>key} as never,app).flatMap(group=>group.items)
    expect(pages.filter(page=>page.id==='browserExtension')).toHaveLength(0)
    expect(pages.map(page=>page.id)).toContain('browserData')
    expect(coreSettingsAvailable(app,'browserData')).toBe(true)
    expect(pages.every(page=>!('badge' in page))).toBe(true)
  }
})
