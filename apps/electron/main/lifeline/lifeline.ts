/**
 * 生命线页：盖在主窗口上的独立一页（apps/electron/lifeline），与工作区不同进程、不共用页面。引擎启动不起来、工作区的界面加载
 * 失败或崩溃时自动出现，好了自动收起；平时由系统菜单的「检查更新」「导出诊断日志」打开。更新与导出诊断都在主进程里做，不需要
 * 引擎与登录。
 *
 * 工作区没有响应时只在它上面问用户，不替用户切走：可能还有没保存的内容。
 */
import { join } from "node:path";
import { app, nativeTheme, WebContentsView, type BrowserWindow, type Rectangle } from "electron";
import { lifelineIpc, type LifelineAction, type LifelineScene, type LifelineState, type LifelineUpdate } from "@shared/ipc/lifeline";
import type { HostStatus } from "../host/host-manager";
import { emit, handle } from "../ipc/handle";
import { preferredLocale } from "../locale";

/** 启动（或中途崩溃后的重启）多久还没好就出来说明；平时启动不到一秒，不闪这一页。 */
const SLOW_START_MS = 8_000;
const SLOW_RESTART_MS = 3_000;

/** 工作区页面的状况。 */
export type PageStatus = { kind: "loading" } | { kind: "running" } | { kind: "failed"; detail: string } | { kind: "crashed" };

export interface LifelineSituation {
  host: HostStatus;
  page: PageStatus;
  /** 等得太久了。 */
  slow: boolean;
  unresponsive: boolean;
  /** 用户打开了「更新与诊断」。 */
  tools: boolean;
  /** 用户看过安全模式的说明了。 */
  safeModeSeen: boolean;
}

/** 另一份安装怎么称呼：应用包或安装目录，不带里面那个可执行文件的位置；命令行的就是它自己。 */
export function installationOf(executable: string, version: string | null): string {
  const location = executable.replace(/[\\/](Contents[\\/]Resources|resources)[\\/]binaries[\\/][^\\/]+$/, "");
  return version === null ? location : `${location} (${version})`;
}

/** 该显示哪一种；不用显示时为 null。 */
export function sceneOf({ host, page, slow, unresponsive, tools, safeModeSeen }: LifelineSituation): LifelineScene | null {
  switch (host.kind) {
    case "waiting":
    case "outdated":
      return { kind: host.kind };
    case "busy":
      return { kind: "busy", detail: host.detail };
    case "occupied":
      return { kind: "occupied", installation: installationOf(host.executable, host.version) };
    case "failed":
      return { kind: "engineFailed", detail: host.detail };
    default:
  }
  // 用户自己打开的那一页不被下面这些顶掉：每一页下面都有更新与诊断，这里只差说明
  if (tools) return { kind: "tools" };
  if (page.kind === "crashed") return { kind: "pageCrashed" };
  // 界面还没起来过的，是启动没成功又在重试，照「正在启动」说
  if (host.kind === "restarting" && page.kind !== "loading" && slow) return { kind: "restarting", detail: host.detail };
  if (host.kind === "ready") {
    if (page.kind === "failed") return { kind: "pageFailed", detail: page.detail };
    if (host.safeMode && !safeModeSeen) return { kind: "safeMode", disabled: host.safeMode };
    if (page.kind === "running") return unresponsive ? { kind: "unresponsive" } : null;
  }
  return slow ? { kind: "starting" } : null;
}

export interface LifelineOptions {
  getWindow: () => BrowserWindow | null;
  getUpdate: () => LifelineUpdate;
  /** 生命线页上的按钮；窗口按钮、收起与打开这一页由本模块自己处理。 */
  act: (action: LifelineAction) => void | Promise<void>;
}

export class Lifeline {
  private situation: LifelineSituation = {
    host: { kind: "starting" },
    page: { kind: "loading" },
    slow: false,
    unresponsive: false,
    tools: false,
    safeModeSeen: false,
  };
  private scene: LifelineScene | null = null;
  private exporting = false;
  private view: { window: BrowserWindow; page: WebContentsView; detach: () => void } | undefined;
  private slowTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: LifelineOptions) {
    const own = (sender: Electron.WebContents): void => {
      if (sender !== this.view?.page.webContents) throw new Error("only the lifeline page may call this");
    };
    handle(lifelineIpc.state, (_payload, event) => {
      own(event.sender);
      return this.state();
    });
    handle(lifelineIpc.act, (action, event) => {
      own(event.sender);
      return this.act(action);
    });
  }

  hostChanged(host: HostStatus): void {
    // 重启途中经过的「正在启动」不改说法：对用户是同一件事
    const restarting = host.kind === "starting" && this.situation.host.kind === "restarting";
    this.update({ host: restarting ? this.situation.host : host });
  }

  pageChanged(page: PageStatus): void {
    this.update({ page, unresponsive: false });
  }

  setUnresponsive(unresponsive: boolean): void {
    this.update({ unresponsive });
  }

  /** 从系统菜单打开；已经因为别的原因显示着时不用动，每一页都有这两项。 */
  open(): void {
    if (this.scene === null || this.scene.kind === "unresponsive") this.update({ tools: true });
  }

  /** 让用户再看一次安全模式的说明。 */
  showSafeMode(): void {
    this.update({ safeModeSeen: false });
  }

  setExporting(exporting: boolean): void {
    this.exporting = exporting;
    this.push();
  }

  /** 更新的状态变了。 */
  refresh(): void {
    this.push();
  }

  /** 应用在退出：收起来，之后不再出现。 */
  close(): void {
    this.closed = true;
    clearTimeout(this.slowTimer);
    this.hide();
  }

  private async act(action: LifelineAction): Promise<void> {
    const window = this.options.getWindow();
    switch (action) {
      case "dismiss":
        this.update({ tools: false, safeModeSeen: true });
        return;
      case "openTools":
        this.update({ tools: true, unresponsive: false });
        return;
      case "keepWaiting":
        this.update({ unresponsive: false });
        return;
      case "minimizeWindow":
        window?.minimize();
        return;
      case "closeWindow":
        window?.close();
        return;
      default:
        await this.options.act(action);
    }
  }

  private update(change: Partial<LifelineSituation>): void {
    if (this.closed) return;
    this.situation = { ...this.situation, ...change };
    const { host, page } = this.situation;
    const settled = host.kind === "ready" && page.kind === "running";
    if (settled) {
      clearTimeout(this.slowTimer);
      this.slowTimer = undefined;
      this.situation.slow = false;
    } else if (this.slowTimer === undefined) {
      this.slowTimer = setTimeout(() => { this.update({ slow: true }); }, host.kind === "restarting" ? SLOW_RESTART_MS : SLOW_START_MS);
    }
    this.scene = sceneOf(this.situation);
    if (this.scene) this.show(this.scene);
    else this.hide();
  }

  private state(): LifelineState {
    return {
      locale: preferredLocale(),
      platform: process.platform,
      version: app.getVersion(),
      scene: this.scene ?? { kind: "tools" },
      update: this.options.getUpdate(),
      exporting: this.exporting,
    };
  }

  private push(): void {
    if (this.view) emit(this.view.page.webContents, lifelineIpc.changed, this.state());
  }

  private show(scene: LifelineScene): void {
    const window = this.options.getWindow();
    if (!window) return;
    if (this.view?.window !== window) {
      this.hide();
      this.view = this.createView(window);
    }
    // 对话框盖在工作区上，看得到下面；其余整页不透明，页面画出来之前也不闪白
    this.view.page.setBackgroundColor(scene.kind === "unresponsive" ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#121212" : "#ffffff");
    this.push();
  }

  private createView(window: BrowserWindow): NonNullable<Lifeline["view"]> {
    const page = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, "../preload/lifeline.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    const contents = page.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => { event.preventDefault(); });
    contents.on("render-process-gone", (_event, { reason }) => {
      if (reason === "clean-exit") return;
      console.error("[Lifeline] the lifeline page is gone:", reason);
      if (this.view?.page === page) this.hide();
    });
    const fit = (): void => {
      const { width, height }: Rectangle = window.getContentBounds();
      page.setBounds({ x: 0, y: 0, width, height });
    };
    fit();
    window.contentView.addChildView(page);
    window.on("resize", fit);
    void contents.loadFile(join(__dirname, "../lifeline/index.html")).then(
      () => { if (window.isFocused()) contents.focus(); },
      (error: unknown) => { console.error("[Lifeline] could not load the lifeline page:", error); },
    );
    return {
      window,
      page,
      detach: () => {
        if (!window.isDestroyed()) {
          window.off("resize", fit);
          window.contentView.removeChildView(page);
          if (window.isFocused()) window.webContents.focus();
        }
        if (!contents.isDestroyed()) contents.close();
      },
    };
  }

  private hide(): void {
    const { view } = this;
    this.view = undefined;
    view?.detach();
  }
}
