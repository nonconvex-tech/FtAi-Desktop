import type { ExternalBrowserServer } from "../browser/external/server";
import { BrowserWindow } from "electron";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { IpcError, unwrapResult } from "@shared/ipc/result";
import { ExternalBrowserError, parseTurnEndParams, type ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { ChromeAgentController } from "../browser/external/chrome-agent-controller";
import type { NativeHostManager } from "../browser/external/host-install";
import { detectChromeExtension } from "../browser/external/extension-status";
import { openChromeExtensionsPage, openChromeWebStore } from "../browser/external/chrome-pages";
import { emit, handle } from "./handle";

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

export function registerBrowserExternalIpc(
  server: ExternalBrowserServer,
  hostManager?: NativeHostManager,
  options: { extensionDirectory?: string } = {},
): () => void {
  let extensionInstalled = false;
  let revision = 0;
  // 扩展目录启动时算一次，查询和推送都带上；定位不到仓库时不带这个字段，界面退回相对路径
  const directory = options.extensionDirectory ? { extensionDirectory: options.extensionDirectory } : {};
  const withExtension = (status: ExternalBrowserStatus): ExternalBrowserStatus => {
    if (status.state === "connected") extensionInstalled = true;
    return { ...status, extensionInstalled, ...directory };
  };
  handle(browserExternalIpc.status, async () => {
    const current = server.getStatus();
    const started = ++revision;
    if (current.state !== "connected" && current.state !== "unsupported") {
      const detected = await detectChromeExtension({ channel: current.channel ?? "dev" });
      // 扫描期间的新握手或更新的扫描优先，旧磁盘快照不能覆盖已经证实的安装状态。
      if (started === revision) extensionInstalled = detected;
    }
    return withExtension(server.getStatus());
  });
  handle(browserExternalIpc.openExtensionsPage, () => expected(() =>
    openChromeExtensionsPage(server.getStatus().channel ?? "dev", false)));
  handle(browserExternalIpc.openExtensionSettings, () => expected(() =>
    openChromeExtensionsPage(server.getStatus().channel ?? "dev", true)));
  // 商店地址固定是正式档的，不看当前档位；handler 有意不接收参数，渲染进程传什么都不参与构造地址。
  handle(browserExternalIpc.openWebStore, () => expected(() => openChromeWebStore()));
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
  const unsubscribe = server.subscribe((status) => {
    revision++;
    const next = withExtension(status);
    for (const window of BrowserWindow.getAllWindows()) emit(window.webContents, browserExternalIpc.statusChanged, next);
  });
  return () => { unsubscribe(); stopCancelled(); agent?.dispose(); };
}
