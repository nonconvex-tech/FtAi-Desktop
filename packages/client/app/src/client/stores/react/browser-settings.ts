import { createStore } from "zustand/vanilla";
import type { PersistenceService } from "@/types/persistence";
import type { browserGuestService } from "@/services/browser-guest.service";
import type {
  BrowserStorageService,
  BrowserStorageDescriptor,
} from "@/services/browser-storage.service";
import type { BrowserStorageDataCategory } from "@shared/browser/browser-storage";
import type { VisitListItem } from "@shared/browser/browser-visit";
import type { BrowserExternalService } from "@/services/browser-external.service";
import type { BrowserToolBridge } from "@/services/browser-tool-bridge.service";
import type { browserLocalServicesService } from "@/services/browser-local-services.service";
import type { windowChromeService } from "@/services/window-chrome.service";
import type { openInSystemBrowser } from "@/services/external-link.service";
import {
  DEFAULT_BROWSER_SEARCH_ENGINE,
  isBrowserSearchEngineId,
  type BrowserSearchEngineId,
} from "@shared/browser/browser-navigation";
import {
  parseBrowserDownloadEvent,
  parseBrowserDownloadSnapshot,
  type BrowserDownloadSnapshot,
  type BrowserDownloadAction,
} from "@shared/browser/browser-download";
import type {
  ExternalBrowserStatus,
  ExternalBrowserErrorCode,
  ExternalInstallResult,
  ExternalRestartResult,
} from "@shared/browser/external/protocol";
import { logger } from "@/lib/logger";
import {
  shouldProbeWebStore,
  type WebStoreProbeState,
  type WebStoreProbeTrigger,
} from "@/lib/browser/external/settings-ui";

/**
 * Chrome 扩展的能力键：就是扩展自己的包名，宿主登记的也是它。
 * 开不开放跟随它的远程可用性，快照里缺这一键时按不开放。
 */
export const BROWSER_EXTENSION_PACKAGE = "@ftai/browser-extension";

/**
 * 设置页 Chrome 部分的错误：Chrome 协议的错误码，加上两个不属于协议的：下载自己的 `download_unavailable`（没有下载地址时界面
 * 本来不给按钮，它只是兜底）与「安装到 Chrome」写清单失败的 `external_install_failed`。
 */
export type ChromeSettingsError = ExternalBrowserErrorCode | "download_unavailable" | "external_install_failed";

/** 只决定用户点击对话链接时的去向，不选择 agent 操作的浏览器。 */
export type ChatLinkBrowser = "builtin" | "system";
const CHAT_LINK_BROWSER_KEY = "browser:chat-link-browser";

export interface BrowserSettingsServices {
  persistence: PersistenceService;
  guest: typeof browserGuestService;
  storage: BrowserStorageService;
  chrome: BrowserExternalService;
  permissions: Pick<
    BrowserToolBridge,
    "listSitePermissions" | "revokeSitePermission"
  >;
  local: typeof browserLocalServicesService;
  window: Pick<typeof windowChromeService, "onFocusChanged">;
  openExternal: typeof openInSystemBrowser;
}
/** 应用级偏好与下载只订阅一次；设置页和地址栏共用。所有 IO 通过入口注入的公开服务。 */
export function createBrowserSettings(services: BrowserSettingsServices) {
  const store = createStore(() => ({
    engine: DEFAULT_BROWSER_SEARCH_ENGINE as BrowserSearchEngineId,
    chatLinkBrowser: "builtin" as ChatLinkBrowser,
    online: false,
    loaded: false,
    saving: false,
    downloads: [] as BrowserDownloadSnapshot[],
    unseen: false,
    dialogs: 0,
    localExpanded: false,
  }));
  let disposed = false,
    ready: Promise<void> | undefined,
    off: (() => void) | undefined,
    writes = Promise.resolve();
  const activeActions = new Set<string>();
  function merge(download: BrowserDownloadSnapshot, event: boolean) {
    if (disposed) return;
    const state = store.getState(),
      old = state.downloads.find(
        (item) => item.downloadId === download.downloadId,
      );
    // 主进程同一毫秒内可以连续交回下载中和完成；实时事件按 IPC 顺序交付，等时戳也必须接收。
    // 查询快照才使用 >=，免得较早发出的历史结果倒退实时状态。
    if (
      old &&
      (event
        ? old.updatedAtMs > download.updatedAtMs
        : old.updatedAtMs >= download.updatedAtMs)
    )
      return;
    const finished = (item: BrowserDownloadSnapshot) =>
      ["completed", "cancelled", "failed"].includes(item.status);
    store.setState({
      downloads: [
        download,
        ...state.downloads.filter(
          (item) => item.downloadId !== download.downloadId,
        ),
      ].sort((a, b) => b.createdAtMs - a.createdAtMs),
      unseen:
        state.unseen ||
        (event &&
          !state.dialogs &&
          (!old || (!finished(old) && finished(download)))),
    });
  }
  function connect() {
    if (ready || disposed) return ready ?? Promise.resolve();
    off = services.guest.onDownloadEvent((raw) => {
      const event = parseBrowserDownloadEvent(raw);
      if (event) merge(event.download, true);
    });
    ready = Promise.all([
      services.persistence
        .get<unknown>("browser:search-engine", DEFAULT_BROWSER_SEARCH_ENGINE)
        .then((value) => {
          if (!disposed)
            store.setState({
              engine: isBrowserSearchEngineId(value)
                ? value
                : DEFAULT_BROWSER_SEARCH_ENGINE,
            });
        }),
      services.persistence
        .get<unknown>("browser:online-suggestions", false)
        .then((value) => {
          if (!disposed) store.setState({ online: value === true });
        }),
      services.persistence
        .get<unknown>(CHAT_LINK_BROWSER_KEY, "builtin")
        .then((value) => {
          // 仅显式选择系统浏览器才交给外部应用，旧版本或异常偏好沿用内置浏览器。
          if (!disposed && value === "system") store.setState({ chatLinkBrowser: value });
        }),
      services.guest
        .getDownloadHistory()
        .then((value) => {
          if (Array.isArray(value))
            for (const raw of value) {
              const item = parseBrowserDownloadSnapshot(raw);
              if (item) merge(item, false);
            }
        })
        .catch((error) =>
          logger.warn(
            "[react:browser-settings] download history failed",
            error,
          ),
        ),
    ])
      .then(() => {
        if (!disposed) store.setState({ loaded: true });
      })
      .catch((error) => {
        logger.warn("[react:browser-settings] preferences unavailable", error);
        if (!disposed) store.setState({ loaded: true });
      });
    return ready;
  }
  /** 偏好写入串行排队；写成功后由调用方给出的 apply 更新对应的 store 字段。 */
  function save(key: string, value: unknown, apply: () => Promise<void> | void) {
    const task = writes
      .catch(() => {})
      .then(async () => {
        await connect();
        if (disposed) return;
        store.setState({ saving: true });
        try {
          await services.persistence.set(key, value);
          if (disposed) return;
          await apply();
        } finally {
          if (!disposed) store.setState({ saving: false });
        }
      });
    writes = task;
    return task;
  }
  return {
    store,
    services,
    expandLocal(value: boolean) {
      if (!disposed) store.setState({ localExpanded: value });
    },
    connect,
    setEngine(value: unknown) {
      if (!isBrowserSearchEngineId(value)) return Promise.resolve();
      const engine: BrowserSearchEngineId = value;
      return save("browser:search-engine", engine, () => store.setState({ engine }));
    },
    setChatLinkBrowser(value: string) {
      if (value !== "builtin" && value !== "system") return Promise.resolve();
      return save(CHAT_LINK_BROWSER_KEY, value, () => store.setState({ chatLinkBrowser: value }));
    },
    setOnline(value: boolean) {
      const online = value === true;
      return save("browser:online-suggestions", online, async () => {
        store.setState({ online });
        if (!online) await services.guest.clearSuggestions().catch(() => {});
      });
    },
    dialog(open: boolean) {
      if (!disposed)
        store.setState((s) => ({
          dialogs: Math.max(0, s.dialogs + (open ? 1 : -1)),
          ...(open ? { unseen: false } : {}),
        }));
    },
    async downloadAction(downloadId: string, action: BrowserDownloadAction) {
      if (disposed || activeActions.has(downloadId)) return false;
      activeActions.add(downloadId);
      try {
        const accepted = await services.guest.performDownloadAction({
          downloadId,
          action,
        });
        if (!disposed && accepted && action === "dismiss")
          store.setState((s) => ({
            downloads: s.downloads.filter(
              (item) => item.downloadId !== downloadId,
            ),
          }));
        return accepted === true;
      } catch {
        return false;
      } finally {
        activeActions.delete(downloadId);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off?.();
      store.setState({ downloads: [], unseen: false, dialogs: 0 });
    },
  };
}
export type ReactBrowserSettings = ReturnType<typeof createBrowserSettings>;

/**
 * 要不要知道能不能访问 Chrome 应用商店：只有正式档、平台支持时，扩展没装（决定唯一安装途径）或装的是离线包
 * （决定要不要建议换商店版）才用得上；其余情况不发探测请求。
 */
function needsWebStore(status: ExternalBrowserStatus): boolean {
  if (status.channel !== "production" || status.state === "unsupported") return false;
  const installed = status.state === "connected" || !!status.extensionInstalled;
  return !installed || status.installSource === "unpacked";
}

/**
 * Chrome 设置的订阅只在页面存活期间建立，推送优先于任何先前发出的扫描。
 * 应用商店的探测结果也只活在这一页：进入页面（第一次拿到用得上它的状态）探一次，重新获得焦点时按
 * {@link shouldProbeWebStore} 决定要不要重探，「重新检查」随时重探。
 */
export function createChromeSettings(
  services: Pick<BrowserSettingsServices, "chrome" | "window">,
) {
  const store = createStore(() => ({
    status: { state: "disconnected" } as ExternalBrowserStatus,
    ready: false,
    opening: false,
    retrying: false,
    /** 「安装到 Chrome」进行中。 */
    installing: false,
    /** 「重启 Chrome」进行中（最长要等 Chrome 退出 20 秒）。 */
    restarting: false,
    /** 上一次「安装到 Chrome」的结果：界面据此说明移除过、找不到 Chrome；页面存活期间有效。 */
    lastInstall: null as ExternalInstallResult | null,
    /** 上一次「重启 Chrome」的结果：没能退出时界面提示手动重启。 */
    lastRestart: null as ExternalRestartResult | null,
    error: null as ChromeSettingsError | null,
    /** 能否访问 Chrome 应用商店：还没探 / 正在探 / 结果。探测中不保留旧结果，界面这时只显示「正在检查…」。 */
    webStore: "idle" as WebStoreProbeState,
    /** 上一次探测拿到结果的时间（毫秒时间戳）；没探过为 null。 */
    webStoreProbedAt: null as number | null,
  }));
  let disposed = false,
    revision = 0,
    query = 0,
    probe = 0,
    off: (() => void) | undefined,
    focus: (() => void) | undefined;
  const code = (value: string): ChromeSettingsError =>
    [
      "chrome_open_failed",
      "download_unavailable",
      "external_install_failed",
      "invalid_params",
      "protocol_version_mismatch",
      "host_binary_missing",
      "host_install_failed",
      "unsupported_platform",
    ].includes(value)
      ? (value as ChromeSettingsError)
      : "browser_disconnected";
  function apply(status: ExternalBrowserStatus) {
    if (disposed) return;
    revision++;
    const previous = store.getState();
    const sameConnection =
      previous.status.state === "connected" &&
      status.state === "connected" &&
      previous.status.browser.instanceId === status.browser.instanceId;
    store.setState({
      status,
      ready: true,
      error: sameConnection ? previous.error : null,
    });
    // 进入页面时探一次：等第一次拿到用得上它的状态才探（开发档、平台不支持、已装商店版都不探），
    // 之后状态变了（比如在 Chrome 里移除了扩展）而从没探过时同样补探一次
    if (store.getState().webStore === "idle") void probeWebStore("enter");
  }
  /**
   * 探测一次能否访问应用商店。迟到的结果按代号丢弃：「重新检查」或焦点触发了新的一次之后，旧的一次再回来也不写；
   * 页面撤下后回来的结果同样不写。IPC 失败（通道已随开关撤下、主进程出错）按访问不了处理，与探测失败同一说法。
   */
  async function probeWebStore(trigger: WebStoreProbeTrigger | "recheck") {
    if (disposed || !needsWebStore(store.getState().status)) return;
    if (trigger !== "recheck" && !shouldProbeWebStore(trigger, store.getState().webStoreProbedAt, Date.now())) return;
    // 同一次进行中的探测不重复发（焦点与推送挤在一起时）；「重新检查」总是重新发
    if (trigger !== "recheck" && store.getState().webStore === "checking") return;
    const token = ++probe;
    store.setState({ webStore: "checking" });
    let result: WebStoreProbeState;
    try {
      const response = await services.chrome.checkWebStore();
      result = response.ok ? response.data.result : "unreachable";
    } catch {
      result = "unreachable";
    }
    if (disposed || token !== probe) return;
    store.setState({ webStore: result, webStoreProbedAt: Date.now() });
  }
  async function reload() {
    const token = ++query,
      start = revision;
    try {
      const result = await services.chrome.status();
      if (disposed || token !== query || start !== revision) return;
      if (result.ok) apply(result.data);
      else store.setState({ error: code(result.error.code) });
    } catch {
      if (!disposed && token === query && start === revision)
        store.setState({ error: "browser_disconnected" });
    }
  }
  return {
    store,
    reload,
    async start() {
      try {
        const release = await services.chrome.subscribe(apply);
        if (disposed) {
          release();
          return;
        }
        off = release;
        focus = services.window.onFocusChanged((focused) => {
          if (!focused) return;
          // 按重新读到的状态决定要不要重探：用户可能刚在 Chrome 里装上或移除了扩展
          void reload().then(() => probeWebStore("focus"));
        });
        await reload();
      } catch {
        if (!disposed) store.setState({ error: "browser_disconnected" });
      }
    },
    async open(action: "extensions" | "detail" | "store" | "download") {
      if (disposed || store.getState().opening) return;
      store.setState({ opening: true, error: null });
      try {
        const opener = {
          store: services.chrome.openWebStore,
          download: services.chrome.openDownload,
          detail: services.chrome.openExtensionSettings,
          extensions: services.chrome.openExtensionsPage,
        }[action];
        const result = await opener.call(services.chrome);
        if (!disposed && !result.ok)
          store.setState({ error: code(result.error.code) });
      } catch {
        if (!disposed) store.setState({ error: "chrome_open_failed" });
      } finally {
        if (!disposed) store.setState({ opening: false });
      }
    },
    /**
     * 「安装到 Chrome」（确认框确认之后调）：交回结果，`written` 时界面接着问要不要重启 Chrome；失败或页面已撤为 null。
     * 写好清单后主进程会推一次状态（`externalManifest`），界面随之换成等 Chrome 重启。
     */
    async install(): Promise<ExternalInstallResult | null> {
      if (disposed || store.getState().installing) return null;
      store.setState({ installing: true, error: null, lastRestart: null });
      try {
        const result = await services.chrome.installToChrome();
        if (disposed) return null;
        if (!result.ok) {
          store.setState({ error: code(result.error.code) });
          return null;
        }
        store.setState({ lastInstall: result.data.result });
        return result.data.result;
      } catch {
        if (!disposed) store.setState({ error: "external_install_failed" });
        return null;
      } finally {
        if (!disposed) store.setState({ installing: false });
      }
    },
    /** 写好清单后重启 Chrome，让它读到清单。主进程同一时间只跑一次，这里也不重复发。 */
    async restartChrome() {
      if (disposed || store.getState().restarting) return;
      store.setState({ restarting: true, error: null, lastRestart: null });
      try {
        const result = await services.chrome.restartChrome();
        if (disposed) return;
        if (result.ok) store.setState({ lastRestart: result.data.result });
        else store.setState({ error: code(result.error.code) });
      } catch {
        if (!disposed) store.setState({ error: "chrome_open_failed" });
      } finally {
        if (!disposed) store.setState({ restarting: false });
      }
    },
    /** 「重新检查」：不看上次探测的时间，马上再探一次能否访问应用商店。 */
    recheckWebStore() {
      return probeWebStore("recheck");
    },
    async retry() {
      if (
        disposed ||
        store.getState().retrying ||
        store.getState().status.nativeHost?.state !== "failed"
      )
        return;
      store.setState({ retrying: true, error: null });
      try {
        const result = await services.chrome.ensureHost();
        if (disposed) return;
        if (!result.ok) store.setState({ error: code(result.error.code) });
        else await reload();
      } catch {
        if (!disposed) store.setState({ error: "host_install_failed" });
      } finally {
        if (!disposed) store.setState({ retrying: false });
      }
    },
    dispose() {
      disposed = true;
      query++;
      probe++;
      off?.();
      focus?.();
    },
  };
}

/** 每次设置子页建立独立读取器；修订号隔离搜索、移除后的刷新以及离页后的迟到数据。 */
export function createBrowserData(services: BrowserSettingsServices) {
  type Sites = Awaited<
    ReturnType<BrowserSettingsServices["permissions"]["listSitePermissions"]>
  >;
  const store = createStore(() => ({
    descriptor: null as BrowserStorageDescriptor | null,
    loading: false,
    failed: false,
    busy: false,
    /** 正在移除的站点 origin，供列表只禁用对应那一行。 */
    removing: null as string | null,
    error: "" as string,
    notice: "",
    visits: [] as VisitListItem[],
    sites: [] as Sites,
  }));
  let disposed = false,
    revision = 0;
  /** 三种读取共用同一个令牌与加载态：fetch 读数据，apply 写回对应字段。 */
  async function run<T>(fetch: () => Promise<T>, apply: (value: T) => void) {
    const token = ++revision;
    store.setState({ loading: true, failed: false, error: "" });
    try {
      const result = await fetch();
      if (disposed || token !== revision) return;
      apply(result);
    } catch {
      if (!disposed && token === revision)
        store.setState({
          failed: true,
          error: "settings.browserData.errors.unavailable",
        });
    } finally {
      if (!disposed && token === revision) store.setState({ loading: false });
    }
  }
  function load(kind: "storage" | "history" | "permissions", query = "") {
    if (kind === "storage")
      return run(() => services.storage.getOrCreateDefault(), (descriptor) => store.setState({ descriptor }));
    if (kind === "history")
      return run(() => services.guest.listVisits(query), (visits) => store.setState({ visits }));
    return run(() => services.permissions.listSitePermissions(), (sites) => store.setState({ sites }));
  }
  async function mutate(
    run: () => Promise<unknown>,
    failure: string,
    after?: () => Promise<void>,
    removing: string | null = null,
  ) {
    if (disposed || store.getState().busy) return false;
    store.setState({ busy: true, removing, error: "", notice: "" });
    revision++;
    try {
      await run();
      if (disposed) return false;
      await after?.();
      return true;
    } catch {
      if (!disposed) store.setState({ error: failure });
      return false;
    } finally {
      if (!disposed) store.setState({ busy: false, removing: null });
    }
  }
  return {
    store,
    load,
    clear(categories: BrowserStorageDataCategory[]) {
      const descriptor = store.getState().descriptor;
      if (!descriptor || !categories.length) return Promise.resolve(false);
      return mutate(async () => {
        await services.storage.clearDefault({
          browserStorageId: descriptor.browserStorageId,
          dataCategories: [...categories],
          timeRange: "all_time",
        });
        if (!disposed)
          store.setState({ notice: "settings.browserData.cleared" });
      }, "settings.browserData.errors.clearFailed");
    },
    removeVisits(urls: string[], query = "") {
      return mutate(
        () => services.guest.removeVisits({ urls }),
        "settings.browserData.history.removeFailed",
        () => load("history", query),
      );
    },
    clearVisits() {
      return mutate(
        () => services.guest.clearVisits(),
        "settings.browserData.history.removeFailed",
        () => load("history"),
      );
    },
    revoke(origin: string) {
      return mutate(
        () => services.permissions.revokeSitePermission(origin),
        "settings.browserData.sitePermissions.removeFailed",
        () => load("permissions"),
        origin,
      );
    },
    dispose() {
      disposed = true;
      revision++;
    },
  };
}
