import type { ChromeTab, ChromeTabsApi } from "./chrome-api";
import type { ConversationGroups } from "./groups";
import {
  AGENT_CURSOR_INJECTION_STYLE, hideAgentCursor, moveAgentCursor, pulseAgentCursor, setAgentOverlaysHidden,
} from "./overlay";
import { AGENT_CURSOR_STYLE } from "../../../packages/shared/browser/agent/agent-overlay-style";
import {
  EXTERNAL_BROWSER_DEBUGGER_COMMANDS, EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS, EXTERNAL_BROWSER_FORWARDED_EVENTS,
  ExternalBrowserError, isRecord, makeExternalTabId, parseDebuggerResumeParams, parseDebuggerSendParams, parseTurnEndParams,
} from "../../../packages/shared/browser/external/protocol";

/**
 * 扩展的调试器会话。扩展只转发调试命令，取结构、算位置等逻辑全在 FtAi。
 *
 * 这里负责的是「安全边界」和「生命周期」：
 * - 分组边界：只有本对话分组里的标签页才能发命令（复用 ConversationGroups.resolveTab）；
 * - 命令白名单：防止 FtAi 代码误用网络 / 存储 / 下载这类命令；
 * - 懒挂：某个标签页第一次需要调试器时才挂，一直挂到这一轮结束（turn.end）；只开网页、读正文从不挂；
 * - 用户点 Chrome 提示条「取消」当作叫停：本轮内这个对话所有标签页都不再重挂，下一轮恢复；
 *   用户在同一轮里亲手发了消息时，FtAi 发 debugger.resume 提前恢复；
 * - 停止（turn.end）、断线让在途的挂载与命令作废，报 turn_stopped；用户点「取消」报 debugger_cancelled；
 * - 对话框（alert / confirm / prompt / 离开此网站）没处理前，其余命令一律报 dialog_pending；
 * - 一轮结束 / 断线 / 心跳失联时卸载，并撤掉光标；分组名 ⏳ / ✅ 与光晕由 ConversationGroups 管，这里在同样的时机通知它；
 * - 页面自己开的新标签页（target=_blank、window.open）收进本对话分组、后台、算 FtAi 开的。
 */
interface ChromeEvent<Listener> { addListener(listener: Listener): void }
export interface ChromeDebuggerApi {
  debugger: {
    attach(target: { tabId: number }, requiredVersion: string): Promise<void>;
    detach(target: { tabId: number }): Promise<void>;
    sendCommand(target: { tabId: number }, method: string, params?: Record<string, unknown>): Promise<unknown>;
    onEvent: ChromeEvent<(source: { tabId?: number }, method: string, params?: unknown) => void>;
    onDetach: ChromeEvent<(source: { tabId?: number }, reason: string) => void>;
    /** 列出所有调试目标及是否已被（任何客户端）附着；可选：旧假 Chrome 没有。 */
    getTargets?(): Promise<{ type: string; tabId?: number; attached: boolean }[]>;
  };
  tabs: {
    onCreated: ChromeEvent<(tab: ChromeTab & { openerTabId?: number; pendingUrl?: string }) => void>;
    onReplaced?: ChromeEvent<(addedTabId: number, removedTabId: number) => void>;
  };
  /** 链接打开的新标签页默认没有 opener，只能靠它知道来自哪一页。可选：旧假 Chrome 没有。 */
  webNavigation?: {
    onCreatedNavigationTarget: ChromeEvent<(details: { sourceTabId: number; tabId: number; url?: string }) => void>;
  };
  windows: {
    // 判断标签页是否「看得见」、页面弹出的是不是独立小窗
    get(windowId: number): Promise<{ id?: number; type?: string; state?: string }>;
  };
}
export type ChromeDebuggerHost = ChromeTabsApi & ChromeDebuggerApi;

type Notify = (method: string, params: unknown) => void;
type Abort = (error: Error) => void;
interface TabSession {
  tabId: number;
  attached: boolean;
  attaching?: Promise<void>;
  /** Chrome 主动摘掉调试器的原因（用户点取消、标签页被关……）；用来把进行中命令的失败翻译成准确的错误码。 */
  detachReason?: string;
  /** 我们自己调用 detach 时 Chrome 可能也会触发 onDetach，这个标记用来忽略这种回声。 */
  detaching: boolean;
  dialog?: { type: string; message: string };
  inflight: Set<Abort>;
  /** 上一次光标画在哪里：位置没变就不必再等飞行动画。 */
  cursor?: { x: number; y: number };
}
interface ConversationState {
  /** 每次一轮结束 / 断线加一：在途的挂载与命令据此发现自己已经过期。 */
  epoch: number;
  /** 本轮内用户点过「取消」：不再自动重挂，直到 turn.end 或 FtAi 发来 debugger.resume。 */
  cancelled: boolean;
  tabs: Map<number, TabSession>;
}

// 调试协议版本：1.3 是内置浏览器也在用的稳定版本
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const MOUSE_METHOD = "Input.dispatchMouseEvent";
const DIALOG_METHOD = "Page.handleJavaScriptDialog";
const SCREENSHOT_METHOD = "Page.captureScreenshot";
// 比页面里的光标位移动画多等一点点，让用户看清「去哪、按了」两拍（位移时长与内置共用一个常量）
const CURSOR_TRAVEL_MS = AGENT_CURSOR_STYLE.travelMs + 20;
// 收尾时处理对话框的命令不能卡住整个收尾：页面都不响应了就直接卸
const CLEANUP_COMMAND_TIMEOUT_MS = 3_000;
// 页面卡死时各个环节都不能无限等：FtAi 对 turn.end 的请求时限是 10 秒，对 debugger.send 是 25 秒。
// 收尾一个标签页：等挂载落定 ≤2s → 处理对话框 ≤3s → 卸载 ≤2s，合计不超过 7s，撤光标 / 光晕与它并行
const CLEANUP_WAIT_ATTACH_MS = 2_000;
const CLEANUP_DETACH_MS = 2_000;
const CLEANUP_INJECT_MS = 2_000;
// debugger.send 整体不超过 24s：挂载 ≤10s、移光标注入 ≤3s、命令时限取 20s 与剩余预算的较小者
const ATTACH_TIMEOUT_MS = 10_000;
const CURSOR_INJECT_MS = 3_000;
const SEND_BUDGET_MS = 24_000;
// 归档时用 Page.close 关页：挂载 2s、启用 1s（含在 CLOSE_STEP 里）、关页 1.5s、等确认 2s、点「留下」1.5s、卸载 1s，单页最坏约 9s，
// 外层 group.close 还有 8s 的单页总预算兜底（均无实测依据）
const CLOSE_ATTACH_MS = 2_000;
const CLOSE_STEP_MS = 1_500;
const CLOSE_CONFIRM_MS = 2_000;
const CLOSE_DETACH_MS = 1_000;

const ALLOWED_COMMANDS = new Set(EXTERNAL_BROWSER_DEBUGGER_COMMANDS);
const FORWARDED_EVENTS = new Set(EXTERNAL_BROWSER_FORWARDED_EVENTS);

function webUrl(url: string | undefined): URL | null {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch { return null; }
}

export class DebuggerSessions {
  private readonly conversations = new Map<string, ConversationState>();
  private readonly byTab = new Map<number, { conversationId: string; session: TabSession }>();
  private notifier: Notify | null = null;
  /** 正在用 Page.close 关的页（归档收尾）：没有会话，靠这里接住它的对话框 / 关闭事件。 */
  private readonly closeWatch = new Map<number, { dialog: boolean; closed: boolean; wake: () => void }>();
  /** 启动时清理上一个 worker 遗留调试器的任务；挂载前要先等它，免得把刚挂上的误卸。 */
  private staleCleanup?: Promise<void>;
  /** 页面开新标签页的处理必须按事件顺序串行：收进分组依赖记录的先后。 */
  private createdChain: Promise<void> = Promise.resolve();
  /** 已经收编过的新标签页：tabs.onCreated 与 onCreatedNavigationTarget 可能同时指向同一个来源，只收编一次。 */
  private readonly adopted = new Set<number>();
  private get instanceId(): string { return typeof this.instance === "function" ? this.instance() : this.instance; }

  constructor(
    private readonly chrome: ChromeDebuggerHost,
    private readonly groups: ConversationGroups,
    private readonly instance: string | (() => string),
  ) {
    // MV3 的 worker 必须在顶层同步注册监听器才能被事件唤醒，background 在顶层构造本对象
    chrome.debugger.onEvent.addListener((source, method, params) => this.handleEvent(source, method, params));
    chrome.debugger.onDetach.addListener((source, reason) => this.handleDetach(source, reason));
    const enqueue = (task: () => Promise<void>) => { this.createdChain = this.createdChain.then(task).catch(() => {}); };
    // 带 opener 的新标签页（window.open 等）直接收编；链接打开的没有 opener，靠导航目标事件
    chrome.tabs.onCreated.addListener((tab) => {
      if (tab.id !== undefined && tab.openerTabId !== undefined) {
        const { id, openerTabId } = tab;
        enqueue(() => this.adoptCreated(id, openerTabId));
      }
    });
    chrome.webNavigation?.onCreatedNavigationTarget.addListener((details) => {
      enqueue(() => this.adoptCreated(details.tabId, details.sourceTabId));
    });
    chrome.tabs.onReplaced?.addListener((added, removed) => this.handleReplaced(added, removed));
    groups.onCloseBlocked = (tabId) => this.stayOnPage(tabId);
    groups.closeByPage = (tabId) => this.closeByPage(tabId);
  }

  /**
   * 归档 / 删除对话时关 FtAi 开的页：先挂调试器，再用 Page.close 关——和模型主动关页同一条路。
   * 弹出「离开此网站？」就当场 Page.handleJavaScriptDialog { accept: false }（从不点「离开」），页面保留，不残留确认框；
   * 没有未保存内容则页面被关掉。挂不上调试器等情况返回 "unavailable"，由调用方退回 tabs.remove。
   * 各步都有时限，用完卸掉自己临时挂的调试器。
   */
  private async closeByPage(tabId: number): Promise<"closed" | "kept" | "unavailable"> {
    const alreadyAttached = this.byTab.get(tabId)?.session.attached === true;
    const watch = { dialog: false, closed: false, wake: () => {} };
    this.closeWatch.set(tabId, watch);
    let attachedHere = false;
    try {
      if (!alreadyAttached) {
        const attaching = this.chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
        try { await this.withTimeout(attaching, CLOSE_ATTACH_MS); }
        catch {
          // 那次挂载若之后才完成，会留下谁也不管的调试器，补一次卸载
          void attaching.then(() => this.chrome.debugger.detach({ tabId }), () => {}).catch(() => {});
          return "unavailable";
        }
        attachedHere = true;
        // 对话框 / 页面关闭事件要先启用 Page 域才会发出
        await this.withTimeout(this.chrome.debugger.sendCommand({ tabId }, "Page.enable"), CLOSE_STEP_MS).catch(() => {});
      }
      await this.withTimeout(this.chrome.debugger.sendCommand({ tabId }, "Page.close"), CLOSE_STEP_MS);
      // 命令一返回页面才开始关：等「页面已关闭」或「弹出确认框」事件（对话框事件随命令响应或稍后到达）
      if (!watch.dialog && !watch.closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, CLOSE_CONFIRM_MS);
          watch.wake = () => { clearTimeout(timer); resolve(); };
        });
      }
      if (watch.closed) return "closed";
      if (watch.dialog) {
        await this.withTimeout(this.chrome.debugger.sendCommand({ tabId }, DIALOG_METHOD, { accept: false }), CLOSE_STEP_MS).catch(() => {});
        return "kept";
      }
      return "unavailable";
    } catch {
      return watch.closed ? "closed" : "unavailable";
    } finally {
      this.closeWatch.delete(tabId);
      if (attachedHere && !watch.closed) {
        try { await this.withTimeout(this.chrome.debugger.detach({ tabId }), CLOSE_DETACH_MS); } catch { /* 页面已关或没附上 */ }
      }
    }
  }

  /**
   * 关页被「离开此网站？」拦下后的善后：把弹窗按「留下」处理（从不点「离开」），用完立刻卸掉调试器。
   * 尽力而为，每一步都有时限，失败无害——页面本来就没关。
   */
  private async stayOnPage(tabId: number): Promise<void> {
    const alreadyAttached = this.byTab.get(tabId)?.session.attached === true;
    try {
      if (!alreadyAttached) await this.withTimeout(this.chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION), CLEANUP_DETACH_MS);
      await this.withTimeout(this.chrome.debugger.sendCommand({ tabId }, DIALOG_METHOD, { accept: false }), CLEANUP_DETACH_MS);
    } catch { /* 附不上或点不了：页面照样没关 */ }
    if (!alreadyAttached) {
      try { await this.withTimeout(this.chrome.debugger.detach({ tabId }), CLEANUP_DETACH_MS); } catch { /* 没附上 */ }
    }
  }

  /** 设置（或传 null 取消）向 FtAi 发通知的出口；连接就绪时挂上，断开时摘掉。 */
  attachNotifier(notify: Notify | null): void {
    this.notifier = notify;
  }

  /** `debugger.send`（协议 5 引入，协议 6 沿用）。 */
  async send(params: unknown): Promise<unknown> {
    const request = parseDebuggerSendParams(params);
    const startedAt = Date.now();
    // 先取对话状态并记下代数：解析标签页要读存储、可能等很久，期间收到 turn.end（停止）的话，
    // 醒来后不能再挂调试器或发命令，否则停止之后页面上又出现「已开始调试」
    const conversation = this.conversation(request.conversationId);
    const epoch = conversation.epoch;
    const stopped = () => conversation.epoch !== epoch;
    // 任何调试命令都算本轮做事，分组名从这一刻起 ⏳。在第一个 await 之前登记，
    // 保证排在随后到达的 turn.end 之前，⏳ 不会盖掉轮末的 ✅
    const working = this.groups.markWorking(request);
    // 分组边界：不在本对话分组里的标签页一律拒绝，不挂调试器、不发命令
    const { tabId } = await this.groups.resolveTab(request);
    await working;
    // 这一轮在等待期间已经结束（用户点了停止 / 断线）：报 turn_stopped，不能说成用户点了「取消」
    if (stopped()) throw new ExternalBrowserError("turn_stopped");
    if (!ALLOWED_COMMANDS.has(request.method)) throw new ExternalBrowserError("command_not_allowed");

    if (conversation.cancelled) throw new ExternalBrowserError("debugger_cancelled");
    // 本轮碰到这个标签页：亮光晕，保持到这一轮结束。只等这个标签自己的光晕：别的标签光晕注入卡住时不受拖累
    await this.groups.touchTab(request.conversationId, tabId);
    if (stopped()) throw new ExternalBrowserError("turn_stopped");
    const session = this.session(request.conversationId, conversation, tabId);
    // 有对话框时页面是卡住的，只放行处理对话框的命令；FtAi 靠 dialog_pending 的类型与文字决定怎么处理
    if (session.dialog && request.method !== DIALOG_METHOD) {
      throw new ExternalBrowserError("dialog_pending", { ...session.dialog });
    }

    await this.ensureAttached(conversation, session);
    if (stopped()) throw new ExternalBrowserError("turn_stopped");
    if (request.method === MOUSE_METHOD) {
      await this.moveCursor(conversation, epoch, session, request.params);
      if (stopped()) throw new ExternalBrowserError("turn_stopped");
    }
    const budget = () => Math.max(1, SEND_BUDGET_MS - (Date.now() - startedAt));
    const result = request.method === SCREENSHOT_METHOD
      ? await this.withOverlaysHidden(session.tabId, () => this.run(session, request.method, request.params, budget()))
      : await this.run(session, request.method, request.params, budget());
    if (request.method === DIALOG_METHOD) session.dialog = undefined;
    return result ?? {};
  }

  /**
   * 转发截图命令之前临时藏起这个标签页上的光标与光晕，截完（成功或失败）放回。
   * Chrome 的光标、光晕注入在网页里，不藏就会被截进图里，模型会把它们当成页面内容。
   * 藏、放都是装饰性的：注入不了（没有站点权限）或卡住都不影响截图本身。
   */
  private async withOverlaysHidden<T>(tabId: number, capture: () => Promise<T>): Promise<T> {
    const injectable = await this.chrome.tabs.get(tabId).then(tab => this.canInject(tab), () => false);
    const toggle = (hidden: boolean) => this.withTimeout(
      this.chrome.scripting.executeScript({ target: { tabId }, func: setAgentOverlaysHidden, args: [hidden] }),
      CURSOR_INJECT_MS,
    ).catch(() => {});
    if (injectable) await toggle(true);
    try {
      return await capture();
    } finally {
      if (injectable) await toggle(false);
    }
  }

  /**
   * 这个标签页上已知挂着的对话框（调试器挂着、收到过弹出事件）。
   * 读取（tabs.read）先查它：页面被对话框阻塞时往里注入脚本只会一直挂着，不如立刻报 dialog_pending。
   */
  pendingDialog(tabId: number): { type: string; message: string } | undefined {
    const dialog = this.byTab.get(tabId)?.session.dialog;
    return dialog ? { ...dialog } : undefined;
  }

  /**
   * `turn.end`（协议 5 引入，协议 8 带标题）：一轮结束或停止，卸调试器、撤光标，没处理的对话框按保守方式关掉；
   * 同时让分组名改 ✅（用 turn.end 带来的标题）、撤掉本轮的光晕。只开过页、读过正文、没挂过调试器的对话同样要改 ✅。
   */
  async turnEnd(params: unknown): Promise<unknown> {
    const { conversationId, title } = parseTurnEndParams(params);
    const conversation = this.conversations.get(conversationId);
    if (conversation) this.conversations.delete(conversationId);
    await Promise.all([
      conversation ? this.dispose(conversation, true) : Promise.resolve(),
      this.groups.endTurn(conversationId, title),
    ]);
    return {};
  }

  /**
   * `debugger.resume`（协议 8）：用户在这个对话里亲手发了消息，FtAi 解除了「已取消」——
   * 清掉这个对话本轮的取消标记，同一轮里接下来的命令照常挂调试器、执行。不挂调试器、不动别的状态；
   * 这个对话本轮没有状态（没点过取消、已经收尾）时什么都不做。
   */
  async resume(params: unknown): Promise<unknown> {
    const { conversationId } = parseDebuggerResumeParams(params);
    const conversation = this.conversations.get(conversationId);
    if (conversation) conversation.cancelled = false;
    return {};
  }

  /**
   * 断线或心跳失联：立即卸掉所有对话的调试器、撤光标。此时连不上 FtAi，不再处理对话框；
   * 所有还显示 ⏳ 的分组一律改 ✅（标题用最近一次请求带来的）、撤掉光晕——收不到 turn.end 了，不能一直挂着 ⏳。
   */
  async shutdown(): Promise<void> {
    const all = [...this.conversations.values()];
    this.conversations.clear();
    await Promise.all([
      ...all.map(conversation => this.dispose(conversation, false)),
      this.groups.endAllTurns(),
    ]);
  }

  /**
   * 后台 worker 重启后的第一次握手完成时，卸掉上一个 worker 遗留的调试器：
   * Chrome 回收 service worker 不会自动卸调试器，页面上会一直挂着「已开始调试此浏览器」。
   * 列出所有已附着的页面目标逐个尝试卸载；别的客户端（开发者工具等）附着的卸不掉，Chrome 会拒绝，无害，直接忽略。
   * 只做一次；已有本地会话占着的标签页不动。挂载会等它做完，所以不会误卸刚挂上的。
   */
  cleanupStale(): Promise<void> {
    this.staleCleanup ??= (async () => {
      let targets: { type: string; tabId?: number; attached: boolean }[] = [];
      try { targets = await this.chrome.debugger.getTargets?.() ?? []; } catch { return; }
      await Promise.all(targets
        .filter(target => target.type === "page" && target.attached && target.tabId !== undefined && !this.byTab.get(target.tabId)?.session.attached)
        .map(async (target) => {
          try { await this.withTimeout(this.chrome.debugger.detach({ tabId: target.tabId! }), CLEANUP_DETACH_MS); } catch { /* 别人附着的 */ }
        }));
    })();
    return this.staleCleanup;
  }

  // —— 会话状态 ——

  private conversation(conversationId: string): ConversationState {
    let state = this.conversations.get(conversationId);
    if (!state) {
      state = { epoch: 0, cancelled: false, tabs: new Map() };
      this.conversations.set(conversationId, state);
    }
    return state;
  }

  private session(conversationId: string, conversation: ConversationState, tabId: number): TabSession {
    let session = conversation.tabs.get(tabId);
    if (!session) {
      session = { tabId, attached: false, detaching: false, inflight: new Set() };
      conversation.tabs.set(tabId, session);
      this.byTab.set(tabId, { conversationId, session });
    }
    return session;
  }

  /**
   * 收尾一个对话：先让在途的挂载与命令作废，再（可选）处理对话框，卸调试器，最后撤光标（光晕由分组模块撤）。
   * 每个标签页的失败互不影响；卸载幂等（turn.end 与断线可能同时发生，同一个调试器只能卸一次）。
   */
  private async dispose(conversation: ConversationState, settleDialogs: boolean): Promise<void> {
    conversation.epoch += 1;
    conversation.cancelled = false;
    const sessions = [...conversation.tabs.values()];
    conversation.tabs.clear();
    for (const session of sessions) {
      if (this.byTab.get(session.tabId)?.session === session) this.byTab.delete(session.tabId);
      // 这一轮结束（停止）或断线让在途的挂载与命令作废：报 turn_stopped，与用户点「取消」区分开
      for (const abort of [...session.inflight]) abort(new ExternalBrowserError("turn_stopped"));
    }
    // 每个标签页的各环节都有时限（页面卡死时 executeScript / detach 可能永不返回），整个收尾必须在 FtAi 的请求时限内返回
    await Promise.all(sessions.map(async (session) => {
      await Promise.all([
        (async () => {
          // 挂载进行中：等它落定（卡住就不等）。挂上之后 ensureAttached 发现 epoch 过期会自己卸；这里再卸一次是幂等的
          if (session.attaching) await this.withTimeout(session.attaching, CLEANUP_WAIT_ATTACH_MS).catch(() => {});
          if (session.attached && settleDialogs && session.dialog) await this.settleDialog(session);
          await this.detach(session);
        })(),
        this.hideCursorOverlay(session.tabId),
      ]);
    }));
  }

  /** 保守地关掉没处理的对话框：alert 点确定；confirm / prompt / 离开此网站（beforeunload）都选取消 / 留下。 */
  private async settleDialog(session: TabSession): Promise<void> {
    const accept = session.dialog?.type === "alert";
    session.dialog = undefined;
    try {
      await this.withTimeout(
        this.chrome.debugger.sendCommand({ tabId: session.tabId }, DIALOG_METHOD, { accept }),
        CLEANUP_COMMAND_TIMEOUT_MS,
      );
    } catch { /* 页面不响应也要继续卸载 */ }
  }

  private withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      operation.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error); },
      );
    });
  }

  private async detach(session: TabSession): Promise<void> {
    if (!session.attached) return;
    // 先同步改标记再 await：并发的第二次卸载看到 false 就直接返回，不会重复卸载
    session.attached = false;
    session.detaching = true;
    try { await this.withTimeout(this.chrome.debugger.detach({ tabId: session.tabId }), CLEANUP_DETACH_MS); }
    catch { /* 标签页已关、调试器已被摘掉，或页面卡死 detach 不返回——都不能拖住收尾 */ }
    finally { session.detaching = false; }
  }

  // —— 挂载 ——

  private async ensureAttached(conversation: ConversationState, session: TabSession): Promise<void> {
    if (session.attached) return;
    session.attaching ??= this.attach(conversation, session).finally(() => { session.attaching = undefined; });
    // 挂载卡住时，收到 turn.end / 断线要能立刻放走等待者（登记成可中止的在途操作）
    await new Promise<void>((resolve, reject) => {
      const abort: Abort = (error) => { session.inflight.delete(abort); reject(error); };
      session.inflight.add(abort);
      session.attaching!.then(
        () => { session.inflight.delete(abort); resolve(); },
        (error: unknown) => { session.inflight.delete(abort); reject(error); },
      );
    });
  }

  private async attach(conversation: ConversationState, session: TabSession): Promise<void> {
    const epoch = conversation.epoch;
    session.detachReason = undefined;
    await this.staleCleanup?.catch(() => {});
    try {
      const attaching = this.chrome.debugger.attach({ tabId: session.tabId }, DEBUGGER_PROTOCOL_VERSION);
      try {
        await this.withTimeout(attaching, ATTACH_TIMEOUT_MS);
      } catch (error) {
        // 超时只是单次失败。那次挂载若之后才完成，会留下谁也不管的调试器，补一次卸载
        void attaching.then(() => this.chrome.debugger.detach({ tabId: session.tabId }), () => {}).catch(() => {});
        throw error;
      }
    } catch (error) {
      // 开着开发者工具、Chrome 内部页、标签页刚被关等
      throw new ExternalBrowserError("debugger_attach_failed", { message: error instanceof Error ? error.message : String(error) });
    }
    session.attached = true;
    // 挂载期间收到 turn.end / 断线：挂上了也要卸掉，否则会留下谁也不管的调试器
    if (conversation.epoch !== epoch) {
      await this.detach(session);
      throw new ExternalBrowserError("turn_stopped");
    }
    try {
      // 对话框、主页面跳转、加载完成这些事件都要先启用 Page 域才会发出
      await this.chrome.debugger.sendCommand({ tabId: session.tabId }, "Page.enable");
    } catch (error) {
      await this.detach(session);
      throw new ExternalBrowserError("debugger_attach_failed", { message: error instanceof Error ? error.message : String(error) });
    }
    // 后台标签页没有焦点：整段填写（insertText）会落空，点击也可能「成功但没生效」（实测复现）。
    // 参考 Codex 的做法，挂上后先让页面表现得像有焦点；这是扩展内部命令，不经白名单，FtAi 也不能转发它。
    // 每次挂上都发（卸掉后焦点模拟随之失效）；失败不影响后续命令，也不重试——最坏情况回到没有它的行为。
    try {
      await this.chrome.debugger.sendCommand({ tabId: session.tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
    } catch { /* 见上 */ }
  }

  // —— 发命令 ——

  /** 发一条命令，带 20 秒时限；被取消 / 标签页关闭 / 收尾时立即以对应错误码失败，不悬挂。 */
  private run(session: TabSession, method: string, params: Record<string, unknown> | undefined, budgetMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        session.inflight.delete(abort);
        settle();
      };
      const abort: Abort = (error) => finish(() => reject(error));
      session.inflight.add(abort);
      // 超时是单次业务错误，不断开调试器：之后的命令照常执行
      timer = setTimeout(() => abort(new ExternalBrowserError("command_timeout")), Math.min(EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS, budgetMs));
      this.chrome.debugger.sendCommand({ tabId: session.tabId }, method, params).then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(this.commandFailure(session, error))),
      );
    });
  }

  /**
   * 把 Chrome 的命令失败翻译成准确的错误码。
   * Chrome 摘掉调试器时，在途命令的拒绝文字没有区分度，必须看 onDetach 记下的原因。
   */
  private commandFailure(session: TabSession, error: unknown): ExternalBrowserError {
    if (session.detachReason !== undefined) return this.detachError(session.detachReason);
    return new ExternalBrowserError("command_failed", { message: error instanceof Error ? error.message : String(error) });
  }

  private detachError(reason: string): ExternalBrowserError {
    if (reason === "target_closed") return new ExternalBrowserError("tab_not_found");
    // 用户打开了开发者工具，Chrome 会把我们的调试器顶掉：和「挂不上」是同一种处境
    if (reason === "replaced_with_devtools") return new ExternalBrowserError("debugger_attach_failed", { message: reason });
    return new ExternalBrowserError("debugger_cancelled");
  }

  // —— Chrome 事件 ——

  private handleEvent(source: { tabId?: number }, method: string, params?: unknown): void {
    const watch = source.tabId === undefined ? undefined : this.closeWatch.get(source.tabId);
    if (watch && method === "Page.javascriptDialogOpening") { watch.dialog = true; watch.wake(); }
    const tracked = source.tabId === undefined ? undefined : this.byTab.get(source.tabId);
    if (!tracked || !FORWARDED_EVENTS.has(method)) return;
    const { session } = tracked;
    const body = isRecord(params) ? params : {};
    if (method === "Page.javascriptDialogOpening") {
      // 缺字段的对话框事件也要按「有对话框」阻塞后续命令，宁可多挡也不能让命令点进有对话框的页面
      session.dialog = {
        type: typeof body.type === "string" ? body.type : "unknown",
        message: typeof body.message === "string" ? body.message : "",
      };
    } else if (method === "Page.javascriptDialogClosed") {
      session.dialog = undefined;
    } else if (method === "Page.frameNavigated") {
      // 只关心主框架：子框架（广告、内嵌页）的跳转不应让 FtAi 作废主页面的元素编号
      const frame = body.frame;
      if (!isRecord(frame) || frame.parentId !== undefined) return;
    }
    this.notify("debugger.event", { tabId: this.externalId(source.tabId!), method, params: body });
  }

  private handleDetach(source: { tabId?: number }, reason: string): void {
    const watch = source.tabId === undefined ? undefined : this.closeWatch.get(source.tabId);
    if (watch && reason === "target_closed") { watch.closed = true; watch.wake(); }
    const tracked = source.tabId === undefined ? undefined : this.byTab.get(source.tabId);
    if (!tracked || tracked.session.detaching) return;
    const { conversationId, session } = tracked;
    session.attached = false;
    session.detachReason = reason;
    session.dialog = undefined;
    // 用户点提示条「取消」当作叫停：本轮内这个对话的所有标签页都不再重挂，下一轮（turn.end 之后）恢复
    if (reason === "canceled_by_user") {
      const conversation = this.conversations.get(conversationId);
      if (conversation) conversation.cancelled = true;
    }
    const error = this.detachError(reason);
    for (const abort of [...session.inflight]) abort(error);
    // 协议 8：带上对话 ID——用户点「取消」时 FtAi 据此给这个对话记「已取消」
    this.notify("debugger.detached", { tabId: this.externalId(source.tabId!), reason, conversationId });
  }

  /**
   * 页面自己开出新标签页（target=_blank、window.open）：opener 在某个对话的分组（或该对话的小窗）里时，
   * 记为本对话的页面、算 FtAi 开的（收尾时会关掉）。
   * 协议 6 起不再通知 FtAi：网页自己开的新页不主动告诉模型，模型用 browser_tabs 就能看到它。
   * - 普通窗口里的新标签页收进分组；
   * - 独立小窗（新窗口、类型非普通）原样保留，只把里面的标签页记为本对话的页面（与 Codex 一致）；
   * - 前台是 Chrome 自己决定的结果，扩展不管：不挪、不关窗、不调用任何改变前台 / 焦点的接口。
   * opener 在分组外（用户自己的操作）、已经关闭、没有 opener（用户新开 / FtAi 自己开）一律不管、不通知。
   */
  private async adoptCreated(tabId: number, openerId: number): Promise<void> {
    if (this.adopted.has(tabId)) return;
    const conversationId = await this.groups.conversationOfTab(openerId);
    if (conversationId === null) return;
    let tab: ChromeTab;
    try { tab = await this.chrome.tabs.get(tabId); } catch { return; }
    const popup = await this.isPopupWindow(tab.windowId);
    const adopted = popup
      ? await this.groups.adoptPopupTab(conversationId, tabId)
      : (await this.groups.adoptTab(conversationId, tabId)) !== null;
    if (!adopted) return;
    // 全部成功才算收编过；失败的那次留给另一个事件再试
    if (this.adopted.size > 500) this.adopted.clear();
    this.adopted.add(tabId);
  }

  /**
   * 标签页换了 ID（Chrome 休眠 / 预渲染替换）：旧 ID 的调试器会话随旧标签页一起没了，直接丢掉；
   * 新 ID 下次用到时按需重新挂载（不迁移已挂载状态）。记录的迁移在 ConversationGroups 里。
   */
  private handleReplaced(_added: number, removedTabId: number): void {
    const tracked = this.byTab.get(removedTabId);
    if (!tracked) return;
    const { conversationId, session } = tracked;
    this.byTab.delete(removedTabId);
    this.conversations.get(conversationId)?.tabs.delete(removedTabId);
    session.attached = false;
    session.detachReason = "target_closed";
    for (const abort of [...session.inflight]) abort(new ExternalBrowserError("tab_not_found"));
  }

  private async isPopupWindow(windowId: number): Promise<boolean> {
    try { return (await this.chrome.windows.get(windowId)).type !== "normal"; } catch { return false; }
  }

  // —— 光标 ——

  /** 看得见的页面：标签页是所在窗口的当前页，且窗口是普通窗口、没有最小化。 */
  private async isVisible(tab: ChromeTab): Promise<boolean> {
    if (!tab.active) return false;
    try {
      const window = await this.chrome.windows.get(tab.windowId);
      return window.type === "normal" && window.state !== "minimized";
    } catch { return false; }
  }

  /**
   * 转发鼠标命令前先把光标移到同一个坐标；只在看得见的页上画，后台页既不画也不等动画。
   * 光标只是提示：注入失败（没有该网站的访问权限等）一律忽略，不能让点击本身失败。
   */
  private async moveCursor(
    conversation: ConversationState, epoch: number, session: TabSession, params: Record<string, unknown> | undefined,
  ): Promise<void> {
    const x = params?.x;
    const y = params?.y;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    try {
      const tab = await this.chrome.tabs.get(session.tabId);
      if (!await this.isVisible(tab)) { session.cursor = undefined; return; }
      if (!await this.canInject(tab)) return;
      // 样式（与内置共用的常量）随这一次注入一起传，一个鼠标事件只注入一次光标脚本
      const injecting = this.chrome.scripting.executeScript({
        target: { tabId: session.tabId }, func: moveAgentCursor, args: [x, y, AGENT_CURSOR_INJECTION_STYLE],
      });
      // 注入完成时对话若已被停止（turn.end / 断线），页面上不能留下光标：补撤一次。
      // 放在注入自己的完成回调上，所以即使注入卡住、超时之后才完成也照样补撤
      void injecting.then(() => { if (conversation.epoch !== epoch) void this.hideCursor(session.tabId); }, () => {});
      await this.withTimeout(injecting, CURSOR_INJECT_MS);
      // 按下时外圈扩散一次（与内置的点击反馈一致）
      if (params?.type === "mousePressed") {
        void this.chrome.scripting.executeScript({
          target: { tabId: session.tabId }, func: pulseAgentCursor, args: [AGENT_CURSOR_INJECTION_STYLE],
        }).catch(() => {});
      }
      const moved = session.cursor?.x !== x || session.cursor?.y !== y;
      session.cursor = { x, y };
      // 拖动途中（按着鼠标键移动）光标跟着走，但不逐步等动画走完，否则一次拖拽要等好几秒
      const dragging = typeof params?.buttons === "number" && params.buttons > 0;
      if (moved && !dragging && conversation.epoch === epoch) await new Promise<void>(resolve => setTimeout(resolve, CURSOR_TRAVEL_MS));
    } catch { /* 见方法注释 */ }
  }

  private async hideCursor(tabId: number): Promise<void> {
    try { await this.withTimeout(this.chrome.scripting.executeScript({ target: { tabId }, func: hideAgentCursor }), CLEANUP_INJECT_MS); }
    catch { /* 页面已经没了或卡死 */ }
  }

  /** 光标和光晕都是装饰：没有该网站的访问权限时 Chrome 会把注入挂起等用户点击，不能为此留下挂起的请求。 */
  private async canInject(tab: ChromeTab): Promise<boolean> {
    const url = webUrl(tab.url);
    if (!url) return false;
    return await this.chrome.permissions.contains({ origins: [`${url.origin}/*`] }).catch(() => false);
  }

  /** 收尾时撤掉光标；光晕按标签由 ConversationGroups 在同一时机撤（它记着本轮碰过哪些标签）。 */
  private async hideCursorOverlay(tabId: number): Promise<void> {
    try {
      const tab = await this.chrome.tabs.get(tabId);
      if (!await this.canInject(tab)) return;
      await this.withTimeout(this.chrome.scripting.executeScript({ target: { tabId }, func: hideAgentCursor }), CLEANUP_INJECT_MS);
    } catch { /* 标签页已经关了，或页面卡死 */ }
  }

  private externalId(tabId: number): string { return makeExternalTabId(this.instanceId, tabId); }

  private notify(method: string, params: unknown): void {
    try { this.notifier?.(method, params); } catch { /* 连接已断开，没有人收 */ }
  }
}
