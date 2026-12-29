/**
 * 生命线页：盖在主窗口上的独立一页（apps/electron/lifeline），与工作区不同进程、不共用页面。引擎启动不起来、工作区的界面加载
 * 失败或崩溃时自动出现，好了自动收起。更新、导出诊断与提交反馈都在主进程里做，不需要引擎与登录。系统菜单的「检查更新」在工作区
 * 照常可用时由应用内的更新弹窗接，不盖住工作区；接不了时打开这一页。
 *
 * 工作区没有响应时只在它上面问用户，不替用户切走：可能还有没保存的内容。
 *
 * 盖在上面挡不住下面的拖窗区：窗口判断一处是不是在拖动自己时，每个页面声明的都算数，页面崩溃了也还算（Electron 的
 * NativeWindow::NonClientHitTest），那里的按钮就点不了。所以会垫在下面的页面只让顶部一条能拖窗，并在这一页右上角
 * 入口的位置留空：启动画面见 host/entry-page.ts，其余见 client-app 的 WindowTitlebar.tsx。
 */
import { join } from "node:path";
import { app, nativeTheme, WebContentsView, type BrowserWindow, type Rectangle } from "electron";
import {
  lifelineIpc,
  type LifelineAction,
  type LifelineFeedbackDraft,
  type LifelineScene,
  type LifelineState,
  type LifelineUpdate,
} from "@shared/ipc/lifeline";
import type { HostStatus } from "../host/host-manager";
import { emit, handle } from "../ipc/handle";
import { preferredLocale } from "../locale";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";
import { reportLifelineGone } from "../sentry";
import { AnonymousFeedback } from "./feedback";
import { sceneOf, workspaceTakesUpdates, type LifelineSituation, type PageStatus } from "./scene";

/** 启动（或中途崩溃后的重启）多久还没好就出来说明；平时启动不到一秒，不闪这一页。 */
const SLOW_START_MS = 8_000;
const SLOW_RESTART_MS = 3_000;
/** 更新正在进行，或只差重启。 */
const UPDATE_UNDER_WAY: ReadonlySet<LifelineUpdate["state"]> = new Set(["checking", "downloading", "ready", "installing"]);

export interface LifelineOptions {
  getWindow: () => BrowserWindow | null;
  getUpdate: () => LifelineUpdate;
  /** 引擎是不是以安全模式启动。 */
  isSafeMode: () => boolean;
  /** 生命线页上的按钮；窗口按钮、反馈、收起与打开这一页由本模块自己处理。 */
  act: (action: LifelineAction) => void | Promise<void>;
  /** 反馈发不出去时存成文件。 */
  saveFeedback: (draft: LifelineFeedbackDraft) => Promise<void>;
}

export class Lifeline {
  private situation: LifelineSituation = {
    host: { kind: "starting" },
    page: { kind: "loading" },
    slow: false,
    unresponsive: false,
    hung: false,
    takesUpdates: false,
    tools: false,
    feedback: false,
    safeModeSeen: false,
  };
  private readonly feedback = new AnonymousFeedback({ situation: () => this.situation, changed: () => { this.push(); } });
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
    handle(lifelineIpc.sendFeedback, (draft, event) => {
      own(event.sender);
      return this.feedback.send(draft);
    });
    handle(lifelineIpc.saveFeedback, (draft, event) => {
      own(event.sender);
      return this.options.saveFeedback(draft);
    });
  }

  hostChanged(host: HostStatus): void {
    // 重启途中经过的「正在启动」不改说法：对用户是同一件事
    const restarting = host.kind === "starting" && this.situation.host.kind === "restarting";
    this.update({ host: restarting ? this.situation.host : host });
  }

  pageChanged(page: PageStatus): void {
    // 新页面可能在交给应用之前就报了能接更新，只在换掉页面时作废
    const takesUpdates = page.kind === "running" && this.situation.takesUpdates;
    this.update({ page, unresponsive: false, hung: false, takesUpdates });
  }

  setUnresponsive(unresponsive: boolean): void {
    this.update({ unresponsive, hung: unresponsive });
  }

  /** 页面报它能不能接应用菜单的「检查更新」。 */
  setTakesUpdates(takesUpdates: boolean): void {
    this.update({ takesUpdates });
  }

  /** 应用菜单的「检查更新」此刻由工作区自己的更新弹窗接。 */
  get workspaceTakesUpdates(): boolean {
    return workspaceTakesUpdates(this.situation);
  }

  /** 打开「更新与反馈」并检查更新；已经在下载或下载好了时不再查，免得丢掉进度。 */
  async open(): Promise<void> {
    this.update({ tools: true });
    if (!UPDATE_UNDER_WAY.has(this.options.getUpdate().state)) await this.options.act("checkUpdate");
  }

  /** 用户换了启动方式、引擎正在重新启动：收起「更新与反馈」，换到安全模式的话重新说明停用了什么。 */
  startingOver(): void {
    this.update({ tools: false, unresponsive: false, safeModeSeen: false });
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
    this.feedback.reset();
    clearTimeout(this.slowTimer);
    this.hide();
  }

  private async act(action: LifelineAction): Promise<void> {
    const window = this.options.getWindow();
    switch (action) {
      case "enterSafeMode":
        this.update({ safeModeSeen: true });
        return;
      case "openTools":
        await this.open();
        return;
      case "closeTools":
        this.update({ tools: false });
        return;
      case "keepWaiting":
        this.update({ unresponsive: false });
        return;
      case "openFeedback":
      case "closeFeedback":
        this.feedback.reset();
        this.update({ feedback: action === "openFeedback" });
        return;
      case "cancelFeedback":
        this.feedback.cancel();
        return;
      case "previewDiagnostics":
        await this.feedback.preview();
        return;
      case "minimizeWindow":
        window?.minimize();
        return;
      case "toggleMaximizeWindow":
        if (window?.isMaximized()) window.unmaximize();
        else window?.maximize();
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
      maximized: this.options.getWindow()?.isMaximized() ?? false,
      safeMode: this.options.isSafeMode(),
      update: this.options.getUpdate(),
      exporting: this.exporting,
      feedback: this.feedback.status,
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
    contents.on("render-process-gone", (_event, { reason, exitCode }) => {
      if (reason === "clean-exit") return;
      mainLog("error", `[Lifeline] the lifeline page is gone: ${reason}`);
      reportLifelineGone(reason, exitCode);
      if (this.view?.page === page) this.hide();
    });
    const fit = (): void => {
      const { width, height }: Rectangle = window.getContentBounds();
      page.setBounds({ x: 0, y: 0, width, height });
    };
    fit();
    window.contentView.addChildView(page);
    const maximizedChanged = (): void => { this.push(); };
    window.on("resize", fit);
    window.on("maximize", maximizedChanged);
    window.on("unmaximize", maximizedChanged);
    void contents.loadFile(join(__dirname, "../lifeline/index.html")).then(
      () => { if (window.isFocused()) contents.focus(); },
      (error: unknown) => {
        mainLog("error", "[Lifeline] could not load the lifeline page:", error);
        atBoundary("lifeline.load", error);
      },
    );
    return {
      window,
      page,
      detach: () => {
        if (!window.isDestroyed()) {
          window.off("resize", fit);
          window.off("maximize", maximizedChanged);
          window.off("unmaximize", maximizedChanged);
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
