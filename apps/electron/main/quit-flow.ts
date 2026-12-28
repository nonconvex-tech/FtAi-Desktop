/**
 * 退出应用。引擎跟着应用退出，进行中的对话会中断，所以有对话在进行时先问用户：等它们完成，还是立即退出。
 *
 * 顺序：问完 → 关窗口（页面卸载时最后一次保存还发得到引擎）→ 停引擎 → 进程退出。装更新触发的退出不走这里：引擎在安装之前已经
 * 停好（updater 的 beforeInstall），安装序列不能被拦。
 */
import { app, dialog, type BrowserWindow, type Event } from "electron";
import type { HostManager } from "./host/host-manager";
import { preferredLocale } from "./locale";

const POLL_MS = 1_000;
/** 有人从外面请应用退出或重启（`ftai` 的停止、重启命令，另一份安装接管）：没有人在跟前答，最多等在跑的对话这么久。 */
const REQUESTED_WAIT_MS = 60_000;

const COPY = {
  "zh-CN": {
    quit: { message: (count: number) => `还有 ${String(count)} 个对话正在进行`, detail: "退出 FtAi 会中断它们。中断的对话下次打开后可以继续。", wait: "完成后退出", now: "立即退出" },
    install: { message: (count: number) => `还有 ${String(count)} 个对话正在进行`, detail: "重启会中断它们。中断的对话下次打开后可以继续。", wait: "完成后重启", now: "立即重启" },
    cancel: "取消",
  },
  "en-US": {
    quit: {
      message: (count: number) => (count === 1 ? "1 conversation is still running" : `${String(count)} conversations are still running`),
      detail: "Quitting FtAi interrupts them. You can continue interrupted conversations the next time you open it.",
      wait: "Quit When Finished",
      now: "Quit Now",
    },
    install: {
      message: (count: number) => (count === 1 ? "1 conversation is still running" : `${String(count)} conversations are still running`),
      detail: "Restarting interrupts them. You can continue interrupted conversations afterwards.",
      wait: "Restart When Finished",
      now: "Restart Now",
    },
    cancel: "Cancel",
  },
} as const;

export interface QuitFlowOptions {
  host: Pick<HostManager, "activity" | "running" | "stop">;
  getWindow: () => BrowserWindow | null;
  /** 真的要退出了：放行关窗、收起托盘。 */
  onQuitting: () => void;
}

export class QuitFlow {
  /** 定了要退出，不再问。 */
  private decided = false;
  private asking = false;
  /** 用户选了等对话完成；再次退出或取消时换掉。 */
  private waiting: AbortController | undefined;
  private engineStopped = false;
  private relaunch = false;

  constructor(private readonly options: QuitFlowOptions) {}

  /** `before-quit`。 */
  beforeQuit(event: Event): void {
    if (this.decided) {
      this.options.onQuitting();
      return;
    }
    event.preventDefault();
    // 隔一轮再退出：不用问的时候这里立即就有结果，而 Electron 还没记下这一次退出被拦住，紧接着的退出会被它一并算作取消
    void this.confirm("quit").then((confirmed) => { if (confirmed) setImmediate(() => { this.quit(); }); });
  }

  /** `will-quit`：窗口都关了，停掉引擎再真的退出。 */
  willQuit(event: Event): void {
    if (this.engineStopped || !this.options.host.running) {
      if (this.relaunch) app.relaunch();
      return;
    }
    event.preventDefault();
    void this.options.host.stop("abort").finally(() => {
      this.engineStopped = true;
      app.quit();
    });
  }

  /**
   * 有对话在进行时问用户，没有就直接答是。用户选了等，就等到它们都完成再答是；期间应用照常使用，再次触发退出时重新问。
   */
  async confirm(what: "quit" | "install"): Promise<boolean> {
    if (this.asking) return false;
    this.asking = true;
    try {
      this.waiting?.abort();
      const count = (await this.options.host.activity())?.activeSessions ?? 0;
      if (count === 0) return true;
      const { cancel, [what]: copy } = COPY[preferredLocale()];
      const window = this.options.getWindow();
      const question = {
        type: "question" as const,
        message: copy.message(count),
        detail: copy.detail,
        buttons: [copy.wait, copy.now, cancel],
        defaultId: 0,
        cancelId: 2,
      };
      const { response } = await (window?.isVisible() ? dialog.showMessageBox(window, question) : dialog.showMessageBox(question));
      if (response !== 0) return response === 1;
    } finally {
      this.asking = false;
    }
    this.waiting = new AbortController();
    return this.idle(this.waiting.signal);
  }

  /** 不问就退出：系统在关机、收到退出信号，或已经问过。 */
  quit(): void {
    this.decided = true;
    this.waiting?.abort();
    app.quit();
  }

  /** 接下来的退出不问，也不主动退出。 */
  allow(): void {
    this.decided = true;
  }

  /** 有人从外面请应用退出或重启：等在跑的对话一会儿再退。 */
  async requested(restart: boolean): Promise<void> {
    this.relaunch ||= restart;
    await this.idle(AbortSignal.timeout(REQUESTED_WAIT_MS));
    this.quit();
  }

  /** 退出途中用户又打开了应用：退出之后重新启动。返回是不是在退出途中。 */
  reopened(): boolean {
    if (this.decided) this.relaunch = true;
    return this.decided;
  }

  /** 等到没有对话在进行；中途作罢时答否。 */
  private async idle(signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      const activity = await this.options.host.activity();
      // 引擎在却没答上来时不当作没有对话
      if (activity ? activity.activeSessions === 0 : !this.options.host.running) return !signal.aborted;
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
    }
    return false;
  }
}
