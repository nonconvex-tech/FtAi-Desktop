import channels from "../../../../browser-extension/channels.json";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { IpcError } from "@shared/ipc/result";
import { isRecord } from "@shared/browser/external/protocol";
import { handle } from "../../ipc/handle";
import { registerBrowserExternalIpc } from "../../ipc/browser-external.ipc";
import type { BrowserChannel } from "./channel";
import { NativeHostManager } from "./host-install";
import { ExternalBrowserServer } from "./server";
import { probeWebStore } from "./web-store-probe";

/**
 * Chrome 扩展功能在主进程的开关（管理端开关的能力键 `@ftai/browser-extension`，由渲染进程经 setEnabled 告诉主进程）。
 *
 * - 建好对象就注册 `browserExternalIpc.setEnabled` 这一条，之后一直在：渲染进程拿到可用性的第一份快照、以及之后每次变化时调它；
 * - 开：新建 socket 服务、注册其余外部浏览器 IPC（外部安装的两个通道只在 macOS 正式档，探测应用商店只在正式档）、在后台确保本机组件就绪（只在 macOS）；
 * - 关：撤销其余 IPC，等在途的本机组件准备与外部安装清单写完，再停 socket 服务；不删已装的本机组件（清单与副本留着，再开时接着用；
 *   扩展照旧低频重试，每次由 Chrome 拉起本机组件，连不上 socket 就退出），也不删外部安装清单，关好之后也不再写它们。不删是有意的：
 *   换账号时可用性会先置为不可用再拉取，删了又装会让清单随之来回写；
 * - 切换串行，按调用顺序执行；重复同值不重复做。
 *
 * socket 服务停掉之后不能再起（`ExternalBrowserServer.stop` 是终态），所以每次开都新建一个，关时丢掉。本机组件安装器整个生命周期
 * 只有一个（第一次开时建）：它写的清单与副本只有一份，两个安装器同时写会让临时文件与 rename 互相踩；状态转给当前那个 socket 服务。
 */
export interface ExternalBrowserFeatureOptions {
  /** 扩展宿主连进来的 socket。 */
  socketPath: string;
  appVersion: string;
  platform: NodeJS.Platform;
  channel: BrowserChannel;
  /** 随包（开发版是仓库 binaries/）的 ftai-browser-host：本机组件安装器的复制来源。 */
  hostBinary: string;
  /** 开发版定位到的扩展目录（设置页开发档引导显示）；定位不到时缺省。 */
  extensionDirectory?: string;
  /** 构建时注入的扩展下载目录；空串表示这个构建没有提供下载。 */
  downloadUrl: string;
  /** 配套的扩展版本：下载 `ftai-browser-extension-<版本>.zip`。 */
  extensionVersion: string;
}

/** 开着时的那一套：关时整套撤下。 */
interface Running {
  server: ExternalBrowserServer;
  /** 撤销外部浏览器 IPC 与订阅（registerBrowserExternalIpc 的收尾）。 */
  unregister: () => void;
}

export class ExternalBrowserFeature {
  private running?: Running;
  /** 切换的队列尾：每次切换排在上一次之后，开关的注册与撤销不交错。 */
  private queue: Promise<void> = Promise.resolve();
  /** 本机组件安装器：第一次开时建（只在 macOS），之后一直用这一个。 */
  private hostManager?: NativeHostManager;
  /** 在途的本机组件写入（确保就绪、设置页「重试」、清旧探针）：关的时候等它们写完。 */
  private readonly writing = new Set<Promise<unknown>>();

  constructor(readonly options: ExternalBrowserFeatureOptions) {
    // 渲染进程在快照就绪前就可能调到它，所以一建好就注册；载荷来自渲染进程，按 unknown 复核形状
    handle(browserExternalIpc.setEnabled, async (payload) => {
      if (!isRecord(payload) || typeof payload.enabled !== "boolean") throw new IpcError("invalid_params");
      await this.setEnabled(payload.enabled);
      return null;
    });
  }

  /** 跟随管理端开关开或关。 */
  setEnabled(enabled: boolean): Promise<void> {
    const next = this.queue.then(() => enabled ? this.open() : this.close());
    // 一次切换失败不拖垮之后的切换：队列只记先后，错误交给这次的调用方
    this.queue = next.catch(() => {});
    return next;
  }

  /** 应用退出：停掉在跑的服务（排在进行中的切换之后）。 */
  stop(): Promise<void> {
    return this.setEnabled(false);
  }

  private async open(): Promise<void> {
    if (this.running) return;
    const { options } = this;
    const supported = options.platform === "darwin" || options.platform === "win32";
    const server = new ExternalBrowserServer({
      socketPath: options.socketPath,
      appVersion: options.appVersion,
      supported,
      channel: options.channel,
    });
    // 本机组件安装器仅在已支持平台（macOS / Windows）创建：其余平台设置页按 unsupported 显示「当前系统暂不支持」，不算安装失败
    const hostManager = supported ? this.ensureHostManager() : undefined;
    // 设置页「重试」也经这里，好让关的时候一并等它写完
    const tracked = hostManager && { ensure: () => this.track(hostManager.ensure()) };
    // 外部安装仅在已支持平台的正式档开启（macOS 写 External Extensions 清单，Windows 写 HKCU 注册表）；写操作同样记成在途写入
    const externalInstall = supported && options.channel === "production"
      ? { track: <T>(write: Promise<T>) => this.track(write) }
      : undefined;
    const unregister = registerBrowserExternalIpc(server, tracked, {
      extensionDirectory: options.extensionDirectory,
      downloadUrl: options.downloadUrl,
      extensionVersion: options.extensionVersion,
      externalInstall,
      // 探测的是正式档扩展的商店条目（外部安装与商店页都装它），开发档从源码加载，用不到；扩展 ID 只取 channels.json，渲染进程不传
      checkWebStore: options.channel === "production" ? () => probeWebStore(channels.production.extensionId) : undefined,
    });
    this.running = { server, unregister };
    // socket 起不来（目录权限不对等）不影响 IPC：设置页照常显示未连接，下次再开时重来
    await server.start().catch((error: unknown) => {
      console.warn("[ExternalBrowser] socket_start_failed", error);
    });
    // 本机组件的准备放在后台：要读写磁盘、算哈希，不让渲染进程的 setEnabled 等它；ensure 自己不抛错，失败只写日志并推给设置页。
    // 关的时候已经等上一次写完，这里开始的总是新的一次，不会与上一次同时写
    if (tracked) void tracked.ensure();
  }

  /** 第一次开时建安装器，并顺带清掉早期验收留下的旧探针（probe4a）；状态转给当前开着的那个 socket 服务。 */
  private ensureHostManager(): NativeHostManager {
    if (this.hostManager) return this.hostManager;
    const { options } = this;
    const hostManager = new NativeHostManager({
      channel: options.channel,
      sourceBinary: options.hostBinary,
      platform: options.platform,
      onStatus: (status) => this.running?.server.setNativeHost(status),
    });
    this.hostManager = hostManager;
    void this.track(hostManager.removeLegacyProbe()).catch((error: unknown) => {
      console.warn("[ExternalBrowser] legacy_probe_cleanup_failed", error);
    });
    return hostManager;
  }

  /** 记下一次在途的写入，写完（成功或失败）自己摘掉。 */
  private track<T>(write: Promise<T>): Promise<T> {
    this.writing.add(write);
    const forget = () => { this.writing.delete(write); };
    write.then(forget, forget);
    return write;
  }

  private async close(): Promise<void> {
    const running = this.running;
    if (!running) return;
    this.running = undefined;
    // 先撤 IPC：关的过程中渲染进程的新调用（含「重试」）不再进到这一套；再等在途的写入写完，关好之后就不会再写清单与副本
    running.unregister();
    await Promise.allSettled([...this.writing]);
    await running.server.stop();
  }
}
