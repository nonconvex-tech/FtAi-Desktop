import type { ExternalBrowserServer } from "../browser/external/server";
import { BrowserWindow } from "electron";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { IpcError, unwrapResult } from "@shared/ipc/result";
import {
  ExternalBrowserError, parseTurnEndParams, type ExternalBrowserConnectionStatus, type ExternalBrowserStatus,
} from "@shared/browser/external/protocol";
import type { InvokeContract } from "@shared/ipc/contract";
import { ChromeAgentController } from "../browser/external/chrome-agent-controller";
import type { NativeHostManager } from "../browser/external/host-install";
import { detectChromeExtension } from "../browser/external/extension-status";
import {
  findChromeApp, openChromeExtensionsPage, openChromeWebStore, openExtensionDownload,
} from "../browser/external/chrome-pages";
import {
  externalManifestExists, installToChrome, removedFromChrome, restartChrome,
} from "../browser/external/external-install";
import { emit, handle as handleOnce, unhandle } from "./handle";

/**
 * 扩展的失败（ExternalBrowserError）是预期内的业务失败：
 * 转成 IpcError，错误码与参数原样交给渲染进程。它是 Error 子类，不转换的话 `handle`
 * 只按消息解析出错误码、丢掉 params，还会把它当作意外异常记录。
 * 连接程序（宿主）的失败不走这里：以宿主状态交回，见下方 ensureHost。
 */
async function expected<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ExternalBrowserError) throw new IpcError(error.code, { params: error.params });
    throw error;
  }
}

export interface BrowserExternalIpcOptions {
  /** 开发版定位到的扩展目录；定位不到仓库时缺省，界面退回相对路径。 */
  extensionDirectory?: string;
  /** 构建时注入的扩展下载目录；空串或缺省表示这个构建没有提供下载。 */
  downloadUrl?: string;
  /** 配套的扩展版本：下载 `ftai-browser-extension-<版本>.zip`，界面据此判断已连接的扩展是否落后。 */
  extensionVersion?: string;
  /**
   * 外部安装（「安装到 Chrome」「重启 Chrome」两个通道与状态里的 `externalManifest`）：只在 macOS 正式档给，
   * 不给时两个通道不注册、状态里不带清单。`track` 把写清单记成在途写入：管理端关掉开关时等它写完再撤，关好之后不再写。
   */
  externalInstall?: { track: <T>(write: Promise<T>) => Promise<T> };
}

/**
 * 注册外部 Chrome 的 IPC（`setEnabled` 除外，它归 ExternalBrowserFeature，一直在）。返回的收尾函数撤掉这里注册的全部通道
 * 与订阅：管理端关掉 Chrome 扩展时整组撤下，渲染进程再调就没有处理器。
 */
export function registerBrowserExternalIpc(
  server: ExternalBrowserServer,
  hostManager?: Pick<NativeHostManager, "ensure">,
  options: BrowserExternalIpcOptions = {},
): () => void {
  const registered: InvokeContract<unknown, unknown>[] = [];
  const handle: typeof handleOnce = (contract, handler) => {
    handleOnce(contract, handler);
    registered.push(contract);
  };
  let extensionInstalled = false;
  // 外部安装清单在不在：与 extensionInstalled 在同一次磁盘检测里算，写好清单后当场置为 true
  let externalManifest = false;
  // Chrome 是否记着移除过：只在清单在、扩展没装时查（这时才会卡在「等 Chrome 安装」），其余情况为 false
  let externalRemoved = false;
  let revision = 0;
  const externalInstall = options.externalInstall;
  // 扩展目录启动时算一次，查询和推送都带上；定位不到仓库时不带这个字段，界面退回相对路径
  const directory = options.extensionDirectory ? { extensionDirectory: options.extensionDirectory } : {};
  // 下载信息是构建时定下的：两项查询和推送都必带，界面据此决定给下载按钮还是「这个版本没有提供扩展下载」
  const downloadUrl = options.downloadUrl ?? "";
  const pairedExtensionVersion = options.extensionVersion ?? "";
  const withExtension = (status: ExternalBrowserConnectionStatus): ExternalBrowserStatus => {
    if (status.state === "connected") extensionInstalled = true;
    return {
      ...status, extensionInstalled, ...(externalInstall ? { externalManifest, externalRemoved } : {}), ...directory,
      download: downloadUrl !== "", pairedExtensionVersion,
    };
  };
  // 整组撤下后不再推：开关关掉时还在写的清单会等写完，写完那一刻这一套已经撤了
  let unregistered = false;
  // 推给所有窗口；修订号随之前进，推送前发出、推送后才返回的磁盘扫描不能再覆盖推送里的状态
  const push = (status: ExternalBrowserConnectionStatus) => {
    if (unregistered) return;
    revision++;
    const next = withExtension(status);
    for (const window of BrowserWindow.getAllWindows()) emit(window.webContents, browserExternalIpc.statusChanged, next);
  };
  handle(browserExternalIpc.status, async () => {
    const current = server.getStatus();
    const started = ++revision;
    if (current.state !== "connected" && current.state !== "unsupported") {
      const channel = current.channel ?? "dev";
      const [detected, manifest] = await Promise.all([
        detectChromeExtension({ channel }),
        externalInstall ? externalManifestExists(channel) : Promise.resolve(false),
      ]);
      // 清单在而扩展没装：可能是装上后用户又在 Chrome 里移除了（或在启用提示里点了移除），Chrome 不会再按清单安装，
      // 只读地查一次移除记录，界面据此改为引导去商店，不一直停在等待状态。不清除这条记录
      const removed = manifest && !detected ? await removedFromChrome({ channel }) : false;
      // 扫描期间的新握手或更新的扫描优先，旧磁盘快照不能覆盖已经证实的安装状态。
      if (started === revision) {
        extensionInstalled = detected;
        externalManifest = manifest;
        externalRemoved = removed;
      }
    }
    return withExtension(server.getStatus());
  });
  handle(browserExternalIpc.openExtensionsPage, () => expected(() =>
    openChromeExtensionsPage(server.getStatus().channel ?? "dev", false)));
  handle(browserExternalIpc.openExtensionSettings, () => expected(() =>
    openChromeExtensionsPage(server.getStatus().channel ?? "dev", true)));
  // 商店地址只从 channels.json 正式档 ID 拼出：handler 不接收参数，避免渲染进程注入外部 URL。
  handle(browserExternalIpc.openWebStore, () => expected(() => openChromeWebStore()));
  // 下载地址只由构建时的下载目录与配套版本拼出：handler 有意不接收参数，渲染进程传什么都不参与构造地址。
  // 构建没有下载地址时界面本来不显示下载按钮，这里只是兜底：错误码是 openDownload 自己的，不是 Chrome 协议的错误码
  handle(browserExternalIpc.openDownload, () => {
    if (!downloadUrl) throw new IpcError("download_unavailable");
    return expected(() => openExtensionDownload(downloadUrl, pairedExtensionVersion));
  });
  // 只有以对话分组为边界的方法；没有列出用户全部标签页、切换标签页的通道。
  // 载荷仍来自渲染进程，server 的各方法按 unknown 复核形状。
  handle(browserExternalIpc.groupList, (params) => expected(() => server.groupList(params)));
  handle(browserExternalIpc.openTab, (params) => expected(() => server.openTab(params)));
  handle(browserExternalIpc.readTab, (params) => expected(() => server.readTab(params)));
  handle(browserExternalIpc.closeTab, (params) => expected(() => server.closeTab(params)));
  handle(browserExternalIpc.closeGroup, (params) => expected(() => server.closeGroup(params)));
  // Chrome 动作层。同一个服务端只建一个控制器——元素编号表、对话框状态要跨多次调用保留。
  // 第一次用到时才建：它构造时订阅调试事件；而扩展只在第一次发命令（懒挂调试器）之后才会有对话框事件，
  // 所以不会漏掉第一个动作之前的事件。
  let agent: ChromeAgentController | undefined;
  const chromeAgent = () => agent ??= new ChromeAgentController(server);
  // 控制器以 Result 交回动作结果：失败里的 details / message 要原样带给模型，这里解包成 IpcError 抛出，
  // 由 `handle` 按预期失败回给渲染进程（与内置浏览器的 browser-agent.ipc 同一做法）。
  handle(browserExternalIpc.act, (params) => expected(async () =>
    unwrapResult(await chromeAgent().act(params as never))));
  handle(browserExternalIpc.turnEnd, (params) => expected(async () => {
    const parsed = parseTurnEndParams(params);
    // 先作废本地的编号表、中止进行中的动作，再通知扩展卸调试器；Chrome 没连着时后一步失败也不影响前一步。
    // 标题一并下发，扩展用它写 ✅ 分组名
    chromeAgent().endTurn(parsed.conversationId);
    await server.turnEnd(parsed);
    return null;
  }));
  // 用户亲手发了消息、FtAi 解除了「已取消」，让扩展清掉这个对话本轮的取消标记
  handle(browserExternalIpc.resumeControl, (params) => expected(async () => {
    await server.resumeControl(params);
    return null;
  }));
  // 用户在 Chrome 调试横幅上点「取消」→ 扩展报 canceled_by_user 的 debugger.detached →
  // 推给所有窗口，渲染进程给这个对话记「已取消」。只有带对话 ID 的才推：不知道是哪个对话就无从记起。
  // Chrome 点一次取消会卸掉所有标签上的调试器，扩展为每个标签各报一次，同一对话可能收到多次，记两次是幂等的
  const stopCancelled = server.subscribeDebugger((event) => {
    if (event.kind !== "detached" || event.reason !== "canceled_by_user" || !event.conversationId) return;
    for (const window of BrowserWindow.getAllWindows()) {
      emit(window.webContents, browserExternalIpc.controlCancelled, { conversationId: event.conversationId });
    }
  });
  // 宿主默认安装，只有设置页的「重试」这一个宿主通道，没有安装、卸载。
  // 有意偏离「预期失败抛 IpcError」的惯例：安装失败本身就是宿主状态的一部分，
  // 与启动时的检查共用 statusChanged 推送这一条显示路径；这里把最终状态（含失败与错误码）正常交回，
  // IPC 只在通道本身出错时失败。安装器只在扩展功能开放且是 macOS 时才有。
  if (hostManager) handle(browserExternalIpc.ensureHost, () => hostManager.ensure());
  if (externalInstall) {
    // 渲染进程不带参数：扩展 ID 固定是正式档（商店上架的那个），更新地址由主进程写死，界面传什么都不参与。
    // 移除过、没装 Chrome 不算失败，以结果交回；只有写文件失败报 external_install_failed
    handle(browserExternalIpc.installToChrome, async () => {
      let result;
      try {
        result = await externalInstall.track(installToChrome({
          channel: "production",
          chromeInstalled: () => findChromeApp() !== null,
          extensionInstalled: async () =>
            server.getStatus().state === "connected" || await detectChromeExtension({ channel: "production" }),
        }));
      } catch (error) {
        console.warn("[ExternalBrowser] external_install_failed", error);
        throw new IpcError("external_install_failed");
      }
      // 写好清单、或发现其实已经装上，都推一次状态：界面当场换成「等 Chrome 重启」或已安装，不必等下一次扫描
      // 写之前刚查过没有移除记录
      if (result === "written") {
        externalManifest = true;
        externalRemoved = false;
      }
      if (result === "already_installed") extensionInstalled = true;
      if (result === "written" || result === "already_installed") push(server.getStatus());
      return { result };
    });
    // 重启最长要等 20 秒，不记成在途写入：它不写 FtAi 的文件，开关撤下时让它照常做完即可，不必拖住撤销。
    // 撤下后迟到的结果照常交回，渲染进程那边的设置页已经不在，会丢弃它
    handle(browserExternalIpc.restartChrome, () => expected(async () => {
      const chromeApp = findChromeApp();
      if (!chromeApp) throw new ExternalBrowserError("chrome_open_failed");
      return { result: await restartChrome(chromeApp) };
    }));
  }
  const unsubscribe = server.subscribe(push);
  return () => {
    unregistered = true;
    for (const contract of registered) unhandle(contract);
    unsubscribe(); stopCancelled(); agent?.dispose();
  };
}
