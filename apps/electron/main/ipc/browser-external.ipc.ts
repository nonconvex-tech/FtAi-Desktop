import type { ExternalBrowserServer } from "../browser/external/server";
import { BrowserWindow } from "electron";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { IpcError, unwrapResult } from "@shared/ipc/result";
import {
  ExternalBrowserError, isRecord, parseTurnEndParams, type ExternalBrowserConnectionStatus, type ExternalBrowserStatus,
  type ExternalInstallSource, type WebStoreProbeResult,
} from "@shared/browser/external/protocol";
import type { InvokeContract } from "@shared/ipc/contract";
import type { BrowserChannel } from "../browser/external/channel";
import { ChromeAgentController } from "../browser/external/chrome-agent-controller";
import type { NativeHostManager } from "../browser/external/host-install";
import { detectChromeExtension, scanChromeExtension } from "../browser/external/extension-status";
import {
  findChromeApp, focusChrome, openChromeExtensionsPage, openChromeWebStore, openExtensionDownload,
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

/**
 * 状态的连接身份：已连接时是这一次连接（握手报上来的浏览器与扩展信息），其余为状态名。
 * 扩展的实例 ID 跨 service worker 回收保留，单靠它分不出前后两次连接；断开时身份先变成 disconnected，前后两次连接因此分得开，
 * 没有断开、直接被新连接接替时则按握手信息认出换没换扩展。
 */
function connectionIdentity(status: ExternalBrowserConnectionStatus): string {
  if (status.state !== "connected") return status.state;
  const { name, version, extensionVersion, instanceId } = status.browser;
  return JSON.stringify([name, version, extensionVersion, instanceId]);
}

/** 正在读的一次安装方式：按哪个连接身份读、读完的 Promise，以及读完后是否已经挂上补推（见 push）。 */
interface SourceReading {
  identity: string;
  done: Promise<void>;
  repush: boolean;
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
  /**
   * 探测能否访问 Chrome 应用商店（`checkWebStore` 通道）：只在正式档给，不给时通道不注册。
   * 探测本身由调用方决定（请求商店更新服务并判定），这里只负责注册通道、合并同时到来的探测。
   */
  checkWebStore?: () => Promise<WebStoreProbeResult>;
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
  // 已装扩展的安装方式；扩展没装或读不出来时没有
  let installSource: ExternalInstallSource | undefined;
  /**
   * 在哪个连接身份下已经读过安装方式（{@link connectionIdentity}）；还没读过时为 undefined。推送时身份变了就作废。
   * 未连接时每次查状态都要扫描磁盘算装没装，安装方式随那次扫描更新；
   * 已连接时按连接缓存：Chrome 工具每次调用前都会查状态，每次都全量扫描 Chrome 配置太重，
   * 而同一次连接里安装方式不会变（换安装方式要先移除扩展，连接随之断开），所以连上后第一次查状态时读一次，之后沿用。
   * 推送换了身份时也在后台按新身份读一次（已连接；协议不符或断开而扩展仍算装着，见 push）。
   * 未连接的身份（协议不符、断开）读过一次就记下，读没读到都算，见 readSource。
   */
  let sourceIdentity: string | undefined;
  // 正在读的那一次：推送与已连接时的查询（设置页与 Chrome 工具挤在一起）共用，不重复扫描；身份变了时作废。
  // 未连接时的查询要算装没装，自己全量扫描，不复用它
  let sourceReading: SourceReading | undefined;
  let revision = 0;
  const externalInstall = options.externalInstall;
  // 扩展目录启动时算一次，查询和推送都带上；定位不到仓库时不带这个字段，界面退回相对路径
  const directory = options.extensionDirectory ? { extensionDirectory: options.extensionDirectory } : {};
  // 下载信息是构建时定下的：两项查询和推送都必带，界面据此决定有没有离线包这条安装途径
  const downloadUrl = options.downloadUrl ?? "";
  const pairedExtensionVersion = options.extensionVersion ?? "";
  const withExtension = (status: ExternalBrowserConnectionStatus): ExternalBrowserStatus => {
    if (status.state === "connected") extensionInstalled = true;
    return {
      ...status, extensionInstalled, ...(externalInstall ? { externalManifest, externalRemoved } : {}), ...directory,
      // 安装方式只跟着「装着」走：扩展没装时不带，免得界面拿上一次扫描的旧方式给出更新提示
      ...(extensionInstalled && installSource ? { installSource } : {}),
      download: downloadUrl !== "", pairedExtensionVersion,
    };
  };
  // 整组撤下后不再推：开关关掉时还在写的清单会等写完，写完那一刻这一套已经撤了
  let unregistered = false;
  // 推给所有窗口；修订号随之前进，推送前发出、推送后才返回的磁盘扫描不能再覆盖推送里的状态
  const push = (status: ExternalBrowserConnectionStatus) => {
    if (unregistered) return;
    revision++;
    // 身份变了（断开、连上、换了连接、协议不符）：手里的安装方式属于之前的状态，不再可信，在读的那一次也一样，一起作废。
    // 不沿用旧值：那是上一个身份下读到的，推出去可能是已经换掉的安装方式；要的话在下面按新身份重读。
    // 本机组件状态变化这类身份没变的推送不清，在读的也照常写回
    const identity = connectionIdentity(status);
    if (identity !== sourceIdentity) {
      installSource = undefined;
      sourceIdentity = undefined;
    }
    if (sourceReading && sourceReading.identity !== identity) sourceReading = undefined;
    const next = withExtension(status);
    for (const window of BrowserWindow.getAllWindows()) emit(window.webContents, browserExternalIpc.statusChanged, next);
    // 这个身份下还没读过安装方式（已连接时是还没读到，见 readSource）时在后台读一次，读到后补推：渲染进程收到推送不会主动重查，
    // 不补推的话设置页要等下一次查状态（窗口重新获得焦点）才有安装方式。
    // 不只已连接要读：协议不符或断开而扩展仍算装着时，详情页的「安装方式」一行与「建议换成应用商店版」看它，缺着这两处就不显示；
    // 协议不符且要更新的是扩展时，更新途径也按它给，缺着会把离线包装的扩展说成走商店更新。
    // 扩展不算装着时推送本来就不带安装方式（见 withExtension），读了也推不出去，不读
    const connected = status.state === "connected";
    const wantsSource = connected
      || ((status.state === "version_mismatch" || status.state === "disconnected") && extensionInstalled);
    if (wantsSource && sourceIdentity !== identity) {
      const reading = readSource(status.channel ?? "dev", identity, !connected);
      // 同一次读取只挂一个补推：读完之前又来同一身份的推送（本机组件状态变化等）共用这次读取，不再各挂一个，
      // 否则读完后同样的状态连推几次
      if (reading && !reading.repush) {
        reading.repush = true;
        void reading.done.then(() => {
          // 只在身份没变、读到了时补推，补推时已缓存，不会再触发读取。
          // 推送里只有扩展算装着时才带安装方式（见 withExtension），不带时补推与刚才那次一样，不推
          if (installSource && extensionInstalled && sourceIdentity === identity) push(server.getStatus());
        }, () => { /* 读失败时不补推，下一次查状态再读 */ });
      }
    }
  };
  // 按连接身份读安装方式：读过就沿用（返回 undefined），正在读就交回同一次（见 sourceIdentity）。
  // emptyCounts 为真时没读到也算这个身份读过（未连接的身份用，见下）
  const readSource = (channel: BrowserChannel, identity: string, emptyCounts: boolean): SourceReading | undefined => {
    if (sourceIdentity === identity) return undefined;
    if (sourceReading?.identity === identity) return sourceReading;
    const reading: SourceReading = {
      identity,
      repush: false,
      done: scanChromeExtension({ channel }).then((scan) => {
        // 读的过程中身份变了（断开、换了连接等）时，推送已作废这一次（sourceReading 换掉了）：结果属于之前的身份，不写
        if (sourceReading !== reading) return;
        installSource = scan.source ?? undefined;
        // 已连接时只有读到了才算这个身份读过：刚装好、刚连上时 Chrome 可能还没把配置写回磁盘，
        // 没读到就不缓存，下一次查状态（或下一次推送）再读，免得整次连接都缺着安装方式。
        // 未连接的身份读没读到都记下：同一身份的推送会反复到来（协议不符而要升级 FtAi 时扩展每隔几秒重试握手、本机组件状态变化等），读不到（扩展装在非标准的 Chrome 数据目录等）
        // 又不记下的话，每次推送都要全量扫描一遍 Chrome 配置；未连接时查状态每次都重新扫描磁盘，不靠这个缓存，后来装上的照样读得到
        if (installSource || emptyCounts) sourceIdentity = identity;
      }).finally(() => {
        if (sourceReading === reading) sourceReading = undefined;
      }),
    };
    sourceReading = reading;
    return reading;
  };
  handle(browserExternalIpc.status, async () => {
    const current = server.getStatus();
    if (current.state === "unsupported") return withExtension(current);
    const channel = current.channel ?? "dev";
    // 已连接时握手已证明扩展在，不再按磁盘改写装没装与清单；安装方式只有磁盘上有（详情页显示它），按连接只读一次
    if (current.state === "connected") {
      await readSource(channel, connectionIdentity(current), false)?.done;
      return withExtension(server.getStatus());
    }
    const started = ++revision;
    const [scan, manifest] = await Promise.all([
      scanChromeExtension({ channel }),
      externalInstall ? externalManifestExists(channel) : Promise.resolve(false),
    ]);
    // 清单在而扩展没装：可能是装上后用户又在 Chrome 里移除了（或在启用提示里点了移除），Chrome 不会再按清单安装，
    // 只读地查一次移除记录，界面据此改为引导去商店，不一直停在等待状态。不清除这条记录
    const removed = manifest && !scan.installed ? await removedFromChrome({ channel }) : false;
    // 扫描期间的新握手或更新的扫描优先，旧磁盘快照不能覆盖已经证实的安装状态。
    // 修订号没变说明扫描期间没有推送，状态的连接身份仍是开始扫描时的那个
    if (started === revision) {
      extensionInstalled = scan.installed;
      externalManifest = manifest;
      externalRemoved = removed;
      // 检测为没装时扫描给出的方式是 null，安装方式随之清掉
      installSource = scan.source ?? undefined;
      sourceIdentity = connectionIdentity(current);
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
  // 画中画：给本轮动过的 Chrome 标签补截一张预览。载荷来自渲染进程，形状由控制器复核；不改坐标参照、轮末之后拒绝，
  // 见 ChromeAgentController.preview
  handle(browserExternalIpc.preview, (params) => expected(() => {
    const record: Record<string, unknown> = isRecord(params) ? params : {};
    return chromeAgent().preview(record.conversationId as string, record.tabId as string);
  }));
  // 画中画：用户点 Chrome 卡片，把 Chrome 调到前台。不接收参数，渲染进程传什么都不参与
  handle(browserExternalIpc.focusChrome, () => expected(() => focusChrome()));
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
  const checkWebStore = options.checkWebStore;
  if (checkWebStore) {
    // 同时到来的探测（多个窗口、焦点与「重新检查」挤在一起）合并成一次请求，都拿这一次的结果。
    // 探测最多 5 秒、只读，不记成在途写入：开关撤下时让它照常做完，迟到的结果交回后渲染进程那边的设置页已撤，会丢弃它
    let probing: Promise<WebStoreProbeResult> | undefined;
    handle(browserExternalIpc.checkWebStore, async () => {
      // 每次真正发出的请求记一行结果（合并进来的调用不重复记），走查时据此数探测了几次
      probing ??= checkWebStore()
        .then((result) => { console.info("[ExternalBrowser] web_store_probe", { result }); return result; })
        .finally(() => { probing = undefined; });
      return { result: await probing };
    });
  }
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
