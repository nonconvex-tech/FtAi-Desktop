import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 主进程的 Chrome 扩展功能跟随管理端开关（能力键 `@ftai/browser-extension`），运行中当场生效：
 * `ExternalBrowserFeature.setEnabled(enabled)` 开时新建 socket 服务、注册外部浏览器 IPC、在后台确保本机组件就绪；
 * 关时先等在途的准备写完，再停服务、撤 IPC，不删已装的本机组件；切换串行执行。本机组件安装器整个生命周期只有一个，
 * 准备一次接一次地写，不会有两次同时写同一份清单与副本。`setEnabled` 这条 IPC 一直注册（功能对象建好就有）。
 * `openDownload` 固定用 Chrome 打开 `<下载目录>/ftai-browser-extension-<配套版本>.zip`，不接受渲染进程传入的任何地址。
 *
 * 只在系统边界换替身：electron 的 ipcMain（把注册与撤销收进 Map）、本机组件安装器（记下调用与写入的起止，不写用户目录；
 * 同真的一样，同一个安装器在途的准备只有一份）、扩展磁盘探测、解析 Chrome 位置与执行 `/usr/bin/open`。socket 服务是真的，开在临时目录里，用「连不连得上」判断服务在不在。
 */
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  /** 注册、撤销的先后（`+通道` / `-通道`），判断切换有没有交错。 */
  trace: [] as string[],
  pushed: [] as { channel: string; payload: unknown }[],
  hosts: [] as { options: any; calls: string[] }[],
  resolve: vi.fn(),
  exec: vi.fn(),
  /** 为 true 时，每次准备写到一半停住，等用例放行（`gates` 里一个放行函数对应一次在途的准备）。 */
  gated: false,
  gates: [] as (() => void)[],
  /** 准备写入清单与副本的起止（`begin:n` / `end:n`），以及同时在写的个数与最大值。 */
  writes: [] as string[],
  active: 0,
  maxActive: 0,
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: any) => { mocks.trace.push(`+${channel}`); mocks.handlers.set(channel, handler); },
    removeHandler: (channel: string) => { mocks.trace.push(`-${channel}`); mocks.handlers.delete(channel); },
  },
  BrowserWindow: { getAllWindows: () => [{ webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => mocks.pushed.push({ channel, payload }) } }] },
}));
vi.mock("../apps/electron/main/browser/external/host-install", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  NativeHostManager: class {
    readonly calls: string[] = [];
    private running?: Promise<unknown>;
    constructor(readonly options: any) { mocks.hosts.push(this); }
    ensure() {
      this.calls.push("ensure");
      return this.running ??= (async () => {
        const id = mocks.writes.filter((entry) => entry.startsWith("begin:")).length + 1;
        mocks.writes.push(`begin:${id}`);
        mocks.active += 1;
        mocks.maxActive = Math.max(mocks.maxActive, mocks.active);
        this.options.onStatus?.({ state: "installing" });
        if (mocks.gated) await new Promise<void>((release) => { mocks.gates.push(release); });
        mocks.active -= 1;
        mocks.writes.push(`end:${id}`);
        this.options.onStatus?.({ state: "ready" });
        return { state: "ready" };
      })().finally(() => { this.running = undefined; });
    }
    removeLegacyProbe() { this.calls.push("removeLegacyProbe"); return Promise.resolve(); }
  },
}));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: vi.fn(async () => false) }));
vi.mock("../apps/electron/main/ipc/launcher.ipc", () => ({ resolveMacAppPath: mocks.resolve }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), execFile: mocks.exec }));

import { browserExternalIpc } from "@shared/ipc/browser-external";
import { ExternalBrowserFeature, type ExternalBrowserFeatureOptions } from "../apps/electron/main/browser/external/feature";
import { invokeHandler } from "./helpers/ipc-main";

const DOWNLOAD = "https://download.example.com/browser-extension";
const CHROME = "/Applications/Google Chrome.app";
const SET_ENABLED = browserExternalIpc.setEnabled.channel;

/** 契约里的 invoke 通道（setEnabled 一直在，其余开着时才在）。 */
const invokeChannels = () => Object.values(browserExternalIpc).filter((contract) => contract.kind === "invoke").map((contract) => contract.channel).sort();

let directory: string;
const features: ExternalBrowserFeature[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear(); mocks.trace.length = 0; mocks.pushed.length = 0; mocks.hosts.length = 0;
  mocks.gated = false; mocks.gates.length = 0; mocks.writes.length = 0; mocks.active = 0; mocks.maxActive = 0;
  mocks.resolve.mockReturnValue(CHROME);
  mocks.exec.mockImplementation((_bin: string, _args: string[], callback: (error: Error | null) => void) => { callback(null); });
  directory = mkdtempSync(join(tmpdir(), "ftai-ext-"));
});
afterEach(async () => {
  // 卡住的准备先全部放行，否则等在途准备的关会一直等下去
  mocks.gated = false;
  for (const release of mocks.gates.splice(0)) release();
  for (const feature of features.splice(0)) await feature.stop().catch(() => {});
  rmSync(directory, { recursive: true, force: true });
});

function feature(options: Partial<ExternalBrowserFeatureOptions> = {}) {
  const value = new ExternalBrowserFeature({
    socketPath: join(directory, "browser-host.sock"),
    appVersion: "0.15.0",
    platform: "darwin",
    channel: "production",
    hostBinary: "/repo/binaries/ftai-browser-host",
    downloadUrl: DOWNLOAD,
    extensionVersion: "1.2.3",
    ...options,
  });
  features.push(value);
  return value;
}

/** socket 服务在不在：连得上就是在。 */
function listening(path = join(directory, "browser-host.sock")): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
  });
}

const registered = () => [...mocks.handlers.keys()].sort();

describe("构造与 setEnabled 通道", () => {
  it("建好功能对象就注册 setEnabled 这一条，别的都不注册；没有 socket，也没建本机组件安装器", async () => {
    feature();
    expect(registered()).toEqual([SET_ENABLED]);
    expect(await listening()).toBe(false);
    expect(mocks.hosts).toHaveLength(0);
  });

  it("渲染进程经 setEnabled 通道开、关；关掉之后这条通道仍在", async () => {
    feature();
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.setEnabled, { enabled: true })).toEqual({ ok: true, data: null });
    expect(await listening()).toBe(true);
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.setEnabled, { enabled: false })).toEqual({ ok: true, data: null });
    expect(await listening()).toBe(false);
    expect(registered()).toEqual([SET_ENABLED]);
  });

  it.each([[{ enabled: "yes" }], [null], [{}], [{ enabled: 1 }]])("坏载荷 %j：报 invalid_params，开关不变", async (payload) => {
    const value = feature();
    await value.setEnabled(true);
    const result = await invokeHandler(mocks.handlers, browserExternalIpc.setEnabled, payload as never);
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await listening()).toBe(true);
  });
});

describe("开、关、再开", () => {
  it("开（macOS）：socket 起来、外部浏览器 IPC 全部注册、建一个安装器并在后台确保本机组件就绪", async () => {
    await feature().setEnabled(true);
    expect(await listening()).toBe(true);
    expect(registered()).toEqual(invokeChannels());
    expect(mocks.hosts).toHaveLength(1);
    expect(mocks.hosts[0].options).toMatchObject({ channel: "production", sourceBinary: "/repo/binaries/ftai-browser-host", platform: "darwin" });
    await vi.waitFor(() => expect(mocks.hosts[0].calls).toContain("ensure"));
  });

  it("关：socket 停掉、只剩 setEnabled；已装的本机组件不删（安装器上除了确保就绪与清旧探针没有别的动作）", async () => {
    const value = feature();
    await value.setEnabled(true);
    await value.setEnabled(false);
    expect(await listening()).toBe(false);
    expect(registered()).toEqual([SET_ENABLED]);
    for (const host of mocks.hosts) expect(host.calls.every((call) => call === "ensure" || call === "removeLegacyProbe")).toBe(true);
  });

  it("关了再开：新的 socket 服务，IPC 重新注册，安装器仍是同一个；状态查询拿到的本机组件状态来自这一次", async () => {
    const value = feature();
    await value.setEnabled(true);
    await value.setEnabled(false);
    await value.setEnabled(true);
    expect(await listening()).toBe(true);
    expect(registered()).toEqual(invokeChannels());
    expect(mocks.hosts).toHaveLength(1);
    await vi.waitFor(async () => {
      const status = await invokeHandler(mocks.handlers, browserExternalIpc.status);
      expect(status).toMatchObject({ ok: true, data: { state: "disconnected", channel: "production", nativeHost: { state: "ready" } } });
    });
  });

  it("重复同值：开两次只建一个安装器、每个通道只注册一次；关两次不报错", async () => {
    const value = feature();
    await value.setEnabled(true);
    await value.setEnabled(true);
    expect(mocks.hosts).toHaveLength(1);
    for (const channel of invokeChannels()) expect(mocks.trace.filter((entry) => entry === `+${channel}`), channel).toHaveLength(1);
    await value.setEnabled(false);
    await expect(value.setEnabled(false)).resolves.toBeUndefined();
    expect(await listening()).toBe(false);
  });

  it("并发切换按调用顺序执行：不等前一次就连着开、关、开，最后是开着，注册与撤销不交错", async () => {
    const value = feature();
    await Promise.all([value.setEnabled(true), value.setEnabled(false), value.setEnabled(true)]);
    expect(await listening()).toBe(true);
    expect(registered()).toEqual(invokeChannels());
    // 每个通道（setEnabled 除外）的轨迹是 + - +：没有在撤销之前重复注册
    for (const channel of invokeChannels().filter((name) => name !== SET_ENABLED)) {
      expect(mocks.trace.filter((entry) => entry.slice(1) === channel), channel).toEqual([`+${channel}`, `-${channel}`, `+${channel}`]);
    }
  });

  it("并发切换：连着开、关，最后是关着", async () => {
    const value = feature();
    await Promise.all([value.setEnabled(true), value.setEnabled(false)]);
    expect(await listening()).toBe(false);
    expect(registered()).toEqual([SET_ENABLED]);
  });

  it("stop()：开着时停掉 socket 服务；从没开过时也正常返回", async () => {
    const value = feature();
    await value.setEnabled(true);
    await value.stop();
    expect(await listening()).toBe(false);
    await expect(feature({ socketPath: join(directory, "other.sock") }).stop()).resolves.toBeUndefined();
  });
});

/** 让出事件循环几轮：排队的切换、socket 的起停与后台的准备都往前走一步。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** 等一次在途的准备停在半路，放行最早的那一次；等不到（这一步没有准备在写）就什么都不做。 */
async function finishOne() {
  for (let i = 0; i < 20 && mocks.gates.length === 0; i++) await settle();
  mocks.gates.shift()?.();
  await settle();
}

/**
 * 按给定顺序执行开（on）、关（off）与「放行最早一次在途的准备」（finish）；开、关都不等上一次，模拟快速来回切换。
 * 每次「关」完成的那一刻记下还有几个准备在写；最后放行剩下的准备，等所有切换完成。
 */
async function drive(value: ExternalBrowserFeature, steps: ("on" | "off" | "finish")[]) {
  const pending: Promise<void>[] = [];
  const atClose: number[] = [];
  let lastClosedAt = -1;
  for (const step of steps) {
    if (step === "finish") { await finishOne(); continue; }
    const call = value.setEnabled(step === "on");
    if (step === "off") void call.then(() => { atClose.push(mocks.active); lastClosedAt = mocks.writes.length; });
    pending.push(call);
    await settle();
  }
  let done = false;
  void Promise.allSettled(pending).then(() => { done = true; });
  for (let i = 0; i < 100 && !done; i++) {
    for (const release of mocks.gates.splice(0)) release();
    await settle();
  }
  expect(done, "切换都应当完成").toBe(true);
  return { atClose, lastClosedAt: () => lastClosedAt };
}

describe("本机组件的准备与开关的先后", () => {
  it("关掉时先等在途的准备写完，才算关好", async () => {
    mocks.gated = true;
    const value = feature();
    await value.setEnabled(true);
    await vi.waitFor(() => expect(mocks.gates).toHaveLength(1));
    let closed = false;
    const closing = value.setEnabled(false).then(() => { closed = true; });
    await settle();
    expect(closed, "准备还停在半路，关不应当已经完成").toBe(false);
    mocks.gates.shift()!();
    await closing;
    expect(mocks.writes).toEqual(["begin:1", "end:1"]);
    expect(mocks.active).toBe(0);
  });

  it("关好之后不再写本机组件清单与副本", async () => {
    mocks.gated = true;
    const value = feature();
    await value.setEnabled(true);
    await vi.waitFor(() => expect(mocks.gates).toHaveLength(1));
    const closing = value.setEnabled(false);
    mocks.gates.shift()!();
    await closing;
    const written = mocks.writes.length;
    await settle(); await settle();
    expect(mocks.writes).toHaveLength(written);
    expect(mocks.writes.some((entry) => entry.startsWith("begin:"))).toBe(true);
    expect(mocks.active).toBe(0);
  });

  it("快速关再开：只有一个安装器，下一次准备等上一次写完才开始", async () => {
    mocks.gated = true;
    const value = feature();
    await value.setEnabled(true);
    await vi.waitFor(() => expect(mocks.gates).toHaveLength(1));
    const off = value.setEnabled(false);
    const on = value.setEnabled(true);
    await settle();
    expect(mocks.writes, "上一次还没写完，不应当开始新的准备").toEqual(["begin:1"]);
    mocks.gates.shift()!();
    await off;
    await vi.waitFor(() => expect(mocks.writes).toEqual(["begin:1", "end:1", "begin:2"]));
    mocks.gates.shift()!();
    await on;
    await vi.waitFor(() => expect(mocks.writes).toEqual(["begin:1", "end:1", "begin:2", "end:2"]));
    expect(mocks.maxActive).toBe(1);
    expect(mocks.hosts).toHaveLength(1);
    expect(await listening()).toBe(true);
  });

  it.each([
    [["on", "off", "on"]],
    [["on", "off", "on", "off", "on"]],
    [["on", "off"]],
    [["on", "finish", "off", "on", "off"]],
    [["on", "off", "finish", "on", "finish"]],
    [["on", "on", "off", "off", "on", "finish", "off"]],
  ] as const)("换一组时序也成立：%j", async (steps) => {
    mocks.gated = true;
    const value = feature();
    const result = await drive(value, [...steps]);
    // 不会有两次准备同时写同一份清单与副本，也只有一个安装器
    expect(mocks.maxActive).toBeLessThanOrEqual(1);
    expect(mocks.hosts.length).toBeLessThanOrEqual(1);
    // 每次关完成的那一刻都没有在写的准备
    expect(result.atClose.every((active) => active === 0), JSON.stringify(result.atClose)).toBe(true);
    // 「finish」只是放行在途的准备，不是开关动作：最终状态看最后一个开或关
    const finalOn = [...steps].reverse().find((step) => step !== "finish") === "on";
    expect(await listening()).toBe(finalOn);
    if (finalOn) {
      expect(registered()).toEqual(invokeChannels());
    } else {
      // 最后是关着：最后一次关完成之后没有新的写入
      await settle(); await settle();
      expect(mocks.writes.slice(result.lastClosedAt()).some((entry) => entry.startsWith("begin:"))).toBe(false);
      expect(registered()).toEqual([SET_ENABLED]);
    }
  });
});

describe("非 macOS", () => {
  it("开着也不建安装器，状态是「当前系统暂不支持」", async () => {
    await feature({ platform: "win32" }).setEnabled(true);
    expect(mocks.hosts).toHaveLength(0);
    const status = await invokeHandler(mocks.handlers, browserExternalIpc.status);
    expect(status).toMatchObject({ ok: true, data: { state: "unsupported" } });
  });
});

describe("状态里的下载信息", () => {
  it.each([
    [DOWNLOAD, true],
    ["", false],
  ])("下载目录 %j：status 带 download=%s 与配套版本", async (downloadUrl, download) => {
    await feature({ downloadUrl }).setEnabled(true);
    const status = await invokeHandler(mocks.handlers, browserExternalIpc.status);
    expect(status).toMatchObject({ ok: true, data: { download, pairedExtensionVersion: "1.2.3" } });
  });

  it("状态推送（statusChanged）同样带上 download 与配套版本", async () => {
    await feature().setEnabled(true);
    await vi.waitFor(() => expect(mocks.pushed.some((push) => push.channel === browserExternalIpc.statusChanged.channel)).toBe(true));
    const last = mocks.pushed.filter((push) => push.channel === browserExternalIpc.statusChanged.channel).at(-1)!;
    expect(last.payload).toMatchObject({ download: true, pairedExtensionVersion: "1.2.3" });
  });
});

describe("openDownload：固定用 Chrome 打开配套版本的 zip", () => {
  it("拼成 <下载目录>/ftai-browser-extension-<配套版本>.zip，只用 /usr/bin/open -a <Chrome>", async () => {
    await feature().setEnabled(true);
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.openDownload)).toEqual({ ok: true, data: { ok: true } });
    expect(mocks.resolve).toHaveBeenCalledWith({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
    expect(mocks.exec.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/open", ["-a", CHROME, `${DOWNLOAD}/ftai-browser-extension-1.2.3.zip`]],
    ]);
  });

  it("渲染进程带来的任何参数都不参与拼地址", async () => {
    await feature().setEnabled(true);
    await invokeHandler(mocks.handlers, browserExternalIpc.openDownload, { url: "https://evil.example/x.zip", version: "9.9.9" } as never);
    const url = mocks.exec.mock.calls[0][1][2] as string;
    expect(url).toBe(`${DOWNLOAD}/ftai-browser-extension-1.2.3.zip`);
  });

  it("下载目录末尾带斜杠时不出现双斜杠", async () => {
    await feature({ downloadUrl: `${DOWNLOAD}/` }).setEnabled(true);
    await invokeHandler(mocks.handlers, browserExternalIpc.openDownload);
    expect(mocks.exec.mock.calls[0][1][2]).toBe(`${DOWNLOAD}/ftai-browser-extension-1.2.3.zip`);
  });

  it("构建没有下载地址：报 download_unavailable，不执行任何命令", async () => {
    await feature({ downloadUrl: "" }).setEnabled(true);
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.openDownload)).toMatchObject({ ok: false, error: { code: "download_unavailable" } });
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("找不到 Chrome：报 chrome_open_failed，不执行任何命令", async () => {
    mocks.resolve.mockReturnValue(null);
    await feature().setEnabled(true);
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.openDownload)).toMatchObject({ ok: false, error: { code: "chrome_open_failed" } });
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("关着时没有这条通道（全停）：建好时没有，开着时有，关掉之后又没有", async () => {
    const value = feature();
    expect(mocks.handlers.has(browserExternalIpc.openDownload.channel)).toBe(false);
    await value.setEnabled(true);
    expect(mocks.handlers.has(browserExternalIpc.openDownload.channel)).toBe(true);
    await value.setEnabled(false);
    expect(mocks.handlers.has(browserExternalIpc.openDownload.channel)).toBe(false);
  });
});

describe("openWebStore：固定用 Chrome 打开正式档商店详情页", () => {
  it("忽略渲染进程传入的任何参数，固定打开 channels.json 正式档商店页", async () => {
    await feature({ downloadUrl: "" }).setEnabled(true);
    expect(await invokeHandler(mocks.handlers, browserExternalIpc.openWebStore, { url: "https://evil.example/" } as never)).toEqual({ ok: true, data: { ok: true } });
    expect(mocks.exec.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/open", ["-a", CHROME, "https://chromewebstore.google.com/detail/cdppicojcgejabligdihhmadlglgmnil"]],
    ]);
  });

  it("关着时没有这条通道（全停）：建好时没有，开着时有，关掉之后又没有", async () => {
    const value = feature();
    expect(mocks.handlers.has(browserExternalIpc.openWebStore.channel)).toBe(false);
    await value.setEnabled(true);
    expect(mocks.handlers.has(browserExternalIpc.openWebStore.channel)).toBe(true);
    await value.setEnabled(false);
    expect(mocks.handlers.has(browserExternalIpc.openWebStore.channel)).toBe(false);
  });
});
