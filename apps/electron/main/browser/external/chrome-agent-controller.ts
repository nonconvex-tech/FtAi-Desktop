import { existsSync } from "node:fs";
import { err, ok, type Result } from "@shared/ipc/result";
import type { ExternalBrowserServer } from "./server.js";
import {
  ExternalBrowserError, canonicalOrigin, isRecord, parseExternalTabId, type ExternalBrowserErrorCode,
  type ExternalDebuggerNotification, type ExternalPreviewFrame,
} from "@shared/browser/external/protocol";
import { buildSnapshot } from "@shared/browser/agent/browser-ax-snapshot";
import {
  invalidateRefTable, lookupRef, type BrowserRefEntry, type BrowserRefTable,
} from "@shared/browser/agent/browser-ref-table";
import {
  BROWSER_AGENT_KEYS, BROWSER_AGENT_MAX_SCROLL_DELTA, BROWSER_AGENT_MAX_TEXT_LENGTH, BROWSER_AGENT_MAX_UPLOAD_FILES,
  BROWSER_AGENT_MODIFIERS, BROWSER_AGENT_WAIT_TIMEOUT_MS, type BrowserAgentKey, type BrowserAgentModifier,
} from "@shared/browser/agent/browser-agent-ipc-params";
import {
  evaluateValue, fetchAxTrees, locateTarget, selectOption, textPresentExpression, viewportCenter, type CdpContext,
} from "../cdp-actions.js";
import {
  toCssPoint, toCssRegion, type CoordinateErrorCode, type ScreenshotReference,
} from "@shared/browser/agent/browser-coordinates";

/**
 * Chrome 动作层。
 *
 * 把内置浏览器控制器里「取结构 / 点击 / 导航 / 截图……」的逻辑跑在 Chrome 调试通道上：
 * 扩展只转发调试命令，所有判断（元素编号、坐标、遮挡检测、下拉、等待）都在这里，
 * 并且与内置浏览器共用 `cdp-actions` 里的同一份实现。
 * 通道只需要 server 的 `debuggerSend` 与 `subscribeDebugger` 两个方法。
 */
export type ChromeDebugChannel = Pick<ExternalBrowserServer, "debuggerSend" | "subscribeDebugger">;

export interface ChromeActionTarget { conversationId: string; title: string; tabId: string }
export type ChromeActionParams = ChromeActionTarget & { kind: string; [field: string]: unknown };

interface DialogInfo { type: string; message: string }

/** 每个标签页的状态。编号表只对取它时的页面有效；对话框、加载状态靠通道事件维护。 */
interface TabState {
  conversationId?: string;
  table: BrowserRefTable | null;
  /** 与 table 分开存：table 为 null（尚未取结构）时代数也要能递增。 */
  generation: number;
  dialog: DialogInfo | null;
  /** 页面已经被关掉（收到 target_closed 摘除事件）。 */
  closed: boolean;
  /** 主页面正在加载（收到主框架跳转、还没收到加载完成）。 */
  loading: boolean;
  /** 最近一次主框架跳转的事件序号：与 endTurn 的序号比先后，判断这次「加载中」是不是一轮结束之前留下的。 */
  loadingSeq: number;
  /** 主框架跳转的累计次数：用来判断「某个动作期间页面有没有跳转」。 */
  navigations: number;
  changed: Set<() => void>;
  /**
   * 这个标签最近一次成功的视口截图，坐标动作与区域截图按它换算。
   * 只在 FtAi 本次运行的内存里；整页、区域截图与截图失败都不更新它。页面跳转、滚动后参照不失效。
   * 画中画的预览不更新它（见 preview）。
   */
  reference: ScreenshotReference | null;
  /**
   * 最近一次经调试器向这个标签发命令的对话、那一轮的代数与对话标题。画中画的预览只给本轮发过调试命令的标签补截：
   * 只读过、没操作过的标签不为预览新挂调试器（不出「正在调试」横幅）；标题沿用这一次的，扩展据它命名分组。
   */
  debugged?: { conversationId: string; epoch: number; title: string };
}

/** 点击等动作发出后，留给「引起跳转」的事件到达的时间。没有实测依据。 */
const NAVIGATION_GRACE_MS = 300;
/** 导航命令返回后，等「主框架跳转」事件的时间（命令返回与事件到达的先后不保证）。同样没有实测依据。 */
const NAVIGATION_START_WAIT_MS = 1_000;
const WAIT_POLL_INTERVAL_MS = 200;
/** Page.close 返回后，等「页面已关闭」或「弹出对话框」事件的时间。没有实测依据。 */
const CLOSE_CONFIRM_WAIT_MS = 2_000;
// 截图规格与内置一致：JPEG、质量 80、最长边 1568
const SCREENSHOT_QUALITY = 80;
const SCREENSHOT_MAX_EDGE = 1_568;
/**
 * 区域截图放大到区域的 4 倍 CSS 像素（再受最长边 1568 约束）。4 是实验验证过的倍数，没有其他依据。
 * 注意 clip.scale 是乘在设备像素比之上的：DPR=2 时 scale 取 2 才是 4 倍 CSS 像素。
 */
const REGION_ZOOM = 4;
/** 拖拽的分步与间隔，与内置一致（实验时用过的 8 步、16 毫秒），没有更细的依据。 */
const DRAG_STEPS = 8;
const DRAG_STEP_INTERVAL_MS = 16;

const REF_PATTERN = /^@?e\d{1,4}$/;
const KEYS = new Set<string>(BROWSER_AGENT_KEYS);
const MODIFIERS = new Set<string>(BROWSER_AGENT_MODIFIERS);   // 比较时不分大小写：模型常写成 Shift
// CDP 的修饰键位掩码
const MODIFIER_BITS: Record<BrowserAgentModifier, number> = { alt: 1, control: 2, meta: 4, shift: 8 };

/** DOM 键名 → CDP 按键参数。Enter 带 text 才会触发表单提交所需的 keypress。 */
const KEY_DEFINITIONS: Record<BrowserAgentKey, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

/** 动作层自己判定的失败（编号不存在、元素被挡……），带信封里的错误码与详情。 */
class ActionFailure extends Error {
  constructor(readonly code: string, readonly details?: unknown, readonly detailMessage?: string) { super(code); }
}
/** 动作进行中弹出了对话框：不再继续发命令，把对话框如实交回。 */
class DialogInterrupt extends Error {}

/** 布局指标里用到的部分：CSS 视口、页面滚动偏移与整页尺寸（取不到整页尺寸时为 null）。 */
interface LayoutMetrics {
  viewport: { width: number; height: number };
  pageX: number;
  pageY: number;
  content: { width: number; height: number } | null;
}

/** 指针类动作的落点，元素编号与坐标（参照截图上的像素）二选一。 */
type Pointer = { ref: string } | { x: number; y: number };
interface Region { x: number; y: number; width: number; height: number }

type Parsed =
  | { kind: "snapshot" | "reload" | "close" }
  | { kind: "screenshot"; fullPage?: boolean; region?: Region }
  | { kind: "back" | "forward"; entryId?: number }
  | ({ kind: "click"; button: "left" | "right"; clickCount: 1 | 2 } & Pointer)
  | ({ kind: "hover" } & Pointer)
  | { kind: "fill"; ref: string; text: string }
  | { kind: "type"; ref?: string; text: string }
  | { kind: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { kind: "select"; ref: string; value: string }
  | { kind: "upload"; ref: string; paths: string[] }
  | { kind: "press"; key: BrowserAgentKey; modifiers: BrowserAgentModifier[] }
  | { kind: "scroll"; deltaX: number; deltaY: number; x?: number; y?: number }
  | { kind: "wait"; until: "load" } | { kind: "wait"; until: "text"; text: string }
  | { kind: "navigate"; url: string }
  | { kind: "history_peek"; direction: "back" | "forward" }
  | { kind: "dialog"; dialogAction: "accept" | "dismiss"; text?: string };

function invalidParams(): never { throw new ActionFailure("invalid_params"); }
/** 坐标换算失败 → 动作层错误码（两个码与内置同名，都不是「停下来问用户」）。 */
function coordinateFailure(code: CoordinateErrorCode): ActionFailure {
  return code === "screenshot_required"
    ? new ActionFailure("screenshot_required")
    : new ActionFailure("coordinate_out_of_range");
}
function refOf(value: unknown): string {
  if (typeof value !== "string" || !REF_PATTERN.test(value)) invalidParams();
  return value.startsWith("@") ? value.slice(1) : value;
}
function textOf(value: unknown, { allowEmpty }: { allowEmpty: boolean }): string {
  if (typeof value !== "string" || value.length > BROWSER_AGENT_MAX_TEXT_LENGTH || (!allowEmpty && !value)) invalidParams();
  return value;
}
/** 上传路径：与内置同一规则——1～20 个绝对路径（相对路径相对于谁说不清，宁可让模型补全）。 */
function uploadPathsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > BROWSER_AGENT_MAX_UPLOAD_FILES) invalidParams();
  for (const path of value) {
    if (typeof path !== "string" || !path || !(path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path))) invalidParams();
  }
  return [...(value as string[])];
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
/** 编号与坐标二选一：都给、都不给、坐标只给一半、坐标不是有限数都算参数不合法（与内置同一规则）。 */
function pointerOf(params: Record<string, unknown>): Pointer {
  const hasRef = params.ref !== undefined;
  const hasX = params.x !== undefined;
  const hasY = params.y !== undefined;
  if (hasRef && (hasX || hasY)) return invalidParams();
  if (hasRef) return { ref: refOf(params.ref) };
  if (!finite(params.x) || !finite(params.y)) return invalidParams();
  return { x: params.x, y: params.y };
}
function scrollDelta(value: unknown): number {
  if (value === undefined) return 0;
  if (!finite(value) || Math.abs(value) > BROWSER_AGENT_MAX_SCROLL_DELTA) return invalidParams();
  return value;
}
/** 截图参数：fullPage 与 region 按「给没给」互斥；区域四个字段都是有限数、宽高大于 0。 */
function screenshotOf(params: Record<string, unknown>): Parsed {
  if (params.fullPage !== undefined && params.region !== undefined) return invalidParams();
  if (params.fullPage !== undefined) {
    if (typeof params.fullPage !== "boolean") return invalidParams();
    return { kind: "screenshot", fullPage: params.fullPage };
  }
  if (params.region !== undefined) {
    const region = params.region;
    if (!isRecord(region) || Object.keys(region).some(key => !["x", "y", "width", "height"].includes(key))) return invalidParams();
    if (!finite(region.x) || !finite(region.y) || !finite(region.width) || !finite(region.height)) return invalidParams();
    if (!(region.width > 0) || !(region.height > 0)) return invalidParams();
    return { kind: "screenshot", region: { x: region.x, y: region.y, width: region.width, height: region.height } };
  }
  return { kind: "screenshot" };
}

/** 参数校验：形状不对一律 invalid_params，不发任何命令。 */
function parseAction(params: Record<string, unknown>): Parsed {
  switch (params.kind) {
    // 工具层不预查弹窗类型（「离开此网站？」不单独弹卡），没有 dialog_state 动作，它按未知动作处理
    case "snapshot": case "reload": case "close":
      return { kind: params.kind };
    case "screenshot": return screenshotOf(params);
    case "back": case "forward": {
      // entryId：审批时 history_peek 查到的那条记录；带上它就跳到这一条，不按当下的下标重算
      if (params.entryId !== undefined && !Number.isInteger(params.entryId)) return invalidParams();
      return { kind: params.kind, ...(params.entryId !== undefined ? { entryId: params.entryId as number } : {}) };
    }
    case "click": {
      // button / clickCount 可省略，省略即普通左键单击；给了就必须是白名单里的值
      const button = params.button ?? "left";
      const clickCount = params.clickCount ?? 1;
      if (button !== "left" && button !== "right") return invalidParams();
      if (clickCount !== 1 && clickCount !== 2) return invalidParams();
      return { kind: "click", ...pointerOf(params), button, clickCount };
    }
    case "hover": return { kind: "hover", ...pointerOf(params) };
    case "fill": return { kind: "fill", ref: refOf(params.ref), text: textOf(params.text, { allowEmpty: true }) };
    // 逐字输入的编号可省略，省略时输入到页面当前获得焦点的元素
    case "type": return {
      kind: "type",
      ...(params.ref !== undefined ? { ref: refOf(params.ref) } : {}),
      text: textOf(params.text, { allowEmpty: false }),
    };
    case "drag": {
      const { fromX, fromY, toX, toY } = params;
      if (!finite(fromX) || !finite(fromY) || !finite(toX) || !finite(toY)) return invalidParams();
      return { kind: "drag", fromX, fromY, toX, toY };
    }
    case "select": return { kind: "select", ref: refOf(params.ref), value: textOf(params.value, { allowEmpty: false }) };
    case "upload": return { kind: "upload", ref: refOf(params.ref), paths: uploadPathsOf(params.paths) };
    case "press": {
      if (typeof params.key !== "string" || !KEYS.has(params.key)) return invalidParams();
      const raw = params.modifiers ?? [];
      if (!Array.isArray(raw) || raw.some(item => typeof item !== "string" || !MODIFIERS.has(item.toLowerCase()))) return invalidParams();
      const modifiers = (raw as string[]).map(item => item.toLowerCase() as BrowserAgentModifier);
      return { kind: "press", key: params.key as BrowserAgentKey, modifiers: [...new Set(modifiers)] };
    }
    case "scroll": {
      // 两个方向至少给一个（缺的按 0）；落点 x、y 成对出现，不给就落在视口中心
      if (params.deltaX === undefined && params.deltaY === undefined) return invalidParams();
      const deltaX = scrollDelta(params.deltaX);
      const deltaY = scrollDelta(params.deltaY);
      if ((params.x === undefined) !== (params.y === undefined)) return invalidParams();
      if (params.x !== undefined && (!finite(params.x) || !finite(params.y))) return invalidParams();
      return { kind: "scroll", deltaX, deltaY, ...(params.x !== undefined ? { x: params.x as number, y: params.y as number } : {}) };
    }
    case "wait":
      if (params.until === "load") return { kind: "wait", until: "load" };
      if (params.until === "text") return { kind: "wait", until: "text", text: textOf(params.text, { allowEmpty: false }) };
      return invalidParams();
    case "navigate": {
      // 只允许 http / https：javascript:、file:、chrome:、data: 等一律不是「打开网页」
      const url = textOf(params.url, { allowEmpty: false });
      let protocol = "";
      try { protocol = new URL(url).protocol; } catch { return invalidParams(); }
      if (protocol !== "http:" && protocol !== "https:") return invalidParams();
      return { kind: "navigate", url };
    }
    case "history_peek":
      if (params.direction !== "back" && params.direction !== "forward") return invalidParams();
      return { kind: "history_peek", direction: params.direction };
    case "dialog":
      if (params.dialogAction !== "accept" && params.dialogAction !== "dismiss") return invalidParams();
      return { kind: "dialog", dialogAction: params.dialogAction, ...(typeof params.text === "string" ? { text: params.text } : {}) };
    default: return invalidParams();
  }
}

export class ChromeAgentController {
  private readonly tabs = new Map<string, TabState>();
  /** 一轮结束 / 停止时用：每个对话的代数与正在执行的动作。 */
  private readonly epochs = new Map<string, number>();
  /** 事件序号：跳转事件与 endTurn 共用，只比先后。 */
  private sequence = 0;
  private readonly endedAt = new Map<string, number>();
  private readonly running = new Map<string, Set<(result: Result<never>) => void>>();
  /**
   * 每个对话里按着左键、还没松开的拖拽，各自的「补发松开」。
   * 停止时 endTurn 要在扩展收到 turn.end（卸调试器）之前就把松开发出去——等卡住的命令自己结束再补发，
   * 那时扩展已经收尾，再发命令会把调试器重新挂上，停止之后页面上又出现「已开始调试」。
   */
  private readonly heldButtons = new Map<string, Set<() => void>>();
  private readonly unsubscribe: () => void;
  private readonly now: () => number;

  constructor(private readonly channel: ChromeDebugChannel, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    // 构造时就订阅：对话框状态要从第一个动作之前开始记（页面可能先弹窗、模型后操作）
    this.unsubscribe = channel.subscribeDebugger(event => this.handleEvent(event));
  }

  dispose(): void { this.unsubscribe(); }

  /** 执行一个动作，结果信封与内置控制器一致；错误码不带 browser_agent_ 前缀。 */
  async act(params: ChromeActionParams): Promise<Result<unknown>> {
    let target: ChromeActionTarget;
    let action: Parsed;
    let expectedOrigin: string | undefined;
    try {
      if (!isRecord(params) || typeof params.conversationId !== "string" || !params.conversationId
        || typeof params.title !== "string" || !parseExternalTabId(params.tabId)) invalidParams();
      target = { conversationId: params.conversationId, title: params.title, tabId: params.tabId };
      action = parseAction(params);
      // 工具层审批 / 核对时确认的站点：动作层执行前核对页面实际站点；必须是规范站点
      if (params.expectedOrigin !== undefined) {
        const origin = canonicalOrigin(params.expectedOrigin);
        if (!origin) invalidParams();
        expectedOrigin = origin;
      }
    } catch (error) {
      return this.failureEnvelope(error);
    }

    const epoch = this.epochOf(target.conversationId);
    const tab = this.tab(target.tabId);
    tab.conversationId = target.conversationId;
    return await new Promise<Result<unknown>>((resolve) => {
      // 停止按钮：endTurn 直接让这个动作以 turn_stopped 返回，不等卡住的命令（停止不是用户点了「取消」）
      const cancel = (result: Result<never>) => resolve(result);
      const group = this.running.get(target.conversationId) ?? new Set();
      this.running.set(target.conversationId, group);
      group.add(cancel);
      this.run(target, epoch, tab, action, expectedOrigin).then(
        (data) => resolve(ok(data)),
        (error: unknown) => resolve(this.failureEnvelope(error)),
      ).finally(() => group.delete(cancel));
    });
  }

  /**
   * 画中画的预览：给本对话的一个标签截一张视口图（JPEG），取视口、设备像素比与参数都与模型的视口截图相同。
   * - 不写这个标签的坐标参照：模型的坐标按它自己看过的那张截图换算，补截若顶替了参照，
   *   模型按旧图给的坐标会被悄悄换算到另一张图上（或该报「要先重截」时不报）。
   * - 本轮没对这个标签发过调试命令、或 endTurn 之后（含预览途中这一轮结束），报 `preview_unavailable`：
   *   不为预览新挂调试器，轮末之后也不再发命令，免得分组变回进行中、调试器被重新挂上。
   *   预览途中这一轮结束时，已发出的命令会被扩展以 `turn_stopped` 中止，或者照样回来；只要代数变了，
   *   不论它怎么回来都按 `preview_unavailable` 报，这一轮的帧也不再交回（轮末之后的补截一律作废）。
   * - 标签不在、通道出错照原错误码报；动作层自己判定的失败（取不到视口等）报 `command_failed`。
   */
  async preview(conversationId: string, tabId: string): Promise<ExternalPreviewFrame> {
    if (typeof conversationId !== "string" || !conversationId || !parseExternalTabId(tabId)) {
      throw new ExternalBrowserError("invalid_params");
    }
    const epoch = this.epochOf(conversationId);
    const debugged = this.tabs.get(tabId)?.debugged;
    if (!debugged || debugged.conversationId !== conversationId || debugged.epoch !== epoch) {
      throw new ExternalBrowserError("preview_unavailable");
    }
    const context = this.contextFor({ conversationId, title: debugged.title, tabId }, epoch, "preview_unavailable");
    const turnEnded = () => this.epochOf(conversationId) !== epoch;
    let shot: ExternalPreviewFrame;
    try {
      shot = (await this.viewportShot(context)).shot;
    } catch (error) {
      if (turnEnded()) throw new ExternalBrowserError("preview_unavailable");
      if (error instanceof ExternalBrowserError) throw error;
      throw new ExternalBrowserError("command_failed");
    }
    if (turnEnded()) throw new ExternalBrowserError("preview_unavailable");
    return shot;
  }

  /**
   * 一轮结束 / 停止：作废本对话所有标签页的编号表，未完成的动作以 turn_stopped 中止。
   * 还按着左键的拖拽先补发松开（同步发出，排在随后的 turn.end 之前，见 heldButtons）。
   */
  endTurn(conversationId: string): void {
    for (const release of [...(this.heldButtons.get(conversationId) ?? [])]) release();
    this.heldButtons.delete(conversationId);
    this.epochs.set(conversationId, this.epochOf(conversationId) + 1);
    this.endedAt.set(conversationId, ++this.sequence);
    for (const cancel of [...(this.running.get(conversationId) ?? [])]) cancel(err({ code: "turn_stopped" }));
    this.running.delete(conversationId);
    for (const tab of this.tabs.values()) {
      if (tab.conversationId !== conversationId) continue;
      tab.table = null;
      tab.generation += 1;
      tab.dialog = null;
      tab.loading = false;   // 同上：一轮结束后调试器被卸，不会再收到加载完成事件
      tab.changed.forEach(notify => notify());
    }
  }

  // —— 事件 ——

  private tab(tabId: string): TabState {
    let state = this.tabs.get(tabId);
    if (!state) {
      state = { table: null, generation: 1, dialog: null, closed: false, loading: false, loadingSeq: 0, navigations: 0, changed: new Set(), reference: null };
      this.tabs.set(tabId, state);
    }
    return state;
  }

  private epochOf(conversationId: string): number { return this.epochs.get(conversationId) ?? 0; }

  private handleEvent(event: ExternalDebuggerNotification): void {
    const tab = this.tab(event.tabId);
    if (event.kind === "detached") {
      // 调试器被摘掉（用户点取消、标签页被关）：页面上的对话框状态不再可信；
      // 加载标记也一并复位——之后不会再有「加载完成」事件，留着只会让等待白等到时限
      tab.dialog = null;
      tab.loading = false;
      if (event.reason === "target_closed") tab.closed = true;
    } else if (event.method === "Page.javascriptDialogOpening") {
      // 缺字段的对话框事件也按「有对话框」处理，宁可多挡也不能在不知情时点进有对话框的页面
      tab.dialog = {
        type: typeof event.params.type === "string" ? event.params.type : "unknown",
        message: typeof event.params.message === "string" ? event.params.message : "",
      };
    } else if (event.method === "Page.javascriptDialogClosed") {
      tab.dialog = null;
    } else if (event.method === "Page.frameNavigated") {
      const frame = event.params.frame;
      // 子框架（广告、内嵌页）的跳转不影响主页面的编号；主页面一跳转，旧编号全部作废
      if (!isRecord(frame) || frame.parentId !== undefined) return;
      this.invalidate(tab);
      tab.loading = true;
      tab.loadingSeq = ++this.sequence;
      tab.navigations += 1;
    } else if (event.method === "Page.loadEventFired") {
      tab.loading = false;
    } else return;
    tab.changed.forEach(notify => notify());
  }

  private invalidate(tab: TabState): void {
    tab.generation += 1;
    tab.table = tab.table ? invalidateRefTable(tab.table) : null;
  }

  /**
   * 页面是否还在加载。一轮结束（endTurn）之前留下的「加载中」标记不算：调试器已经被卸掉，
   * 不会再有加载完成事件，按它等只会白等到时限。标签页还没关联到对话（事件先于第一个动作到达）时同样靠序号判断。
   */
  private isLoading(tab: TabState): boolean {
    if (!tab.loading) return false;
    const ended = tab.conversationId ? this.endedAt.get(tab.conversationId) : undefined;
    return !(ended !== undefined && ended > tab.loadingSeq);
  }

  /** 等条件成立；时限到了返回 false。条件在每次状态变化和定时器到点时重新判断。 */
  private waitUntil(tab: TabState, condition: () => boolean, timeoutMs: number): Promise<boolean> {
    if (condition()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (met: boolean) => { clearTimeout(timer); tab.changed.delete(check); resolve(met); };
      const check = () => { if (condition()) finish(true); };
      tab.changed.add(check);
      timer = setTimeout(() => finish(condition()), timeoutMs);
    });
  }

  // —— 执行 ——

  private async run(target: ChromeActionTarget, epoch: number, tab: TabState, action: Parsed, expectedOrigin?: string): Promise<unknown> {
    const context = this.contextFor(target, epoch);
    // 导航类动作本来就会换站点，对话框动作与站点无关；其余动作先核对页面实际站点还是审批时确认的那个
    const exempt = ["navigate", "back", "forward", "dialog", "history_peek", "close"];
    if (expectedOrigin && !exempt.includes(action.kind)) await this.assertSite(context, expectedOrigin);
    switch (action.kind) {
      case "snapshot": return await this.snapshot(target, tab, context);
      case "screenshot": return await this.screenshot(context, tab, action);
      case "close": return await this.closePage(target, tab, context);
      case "history_peek": {
        const { entry } = await this.historyTarget(context, action.direction);
        return { url: entry.url, entryId: entry.id };
      }
      case "wait": return await this.waitFor(tab, context, action);
      case "navigate": return await this.navigate(tab, context, () => this.startNavigation(context, action.url));
      case "reload": return await this.navigate(tab, context, async () => { await context.send("Page.reload"); });
      case "back": case "forward":
        return await this.navigate(tab, context, async () => {
          const entry = action.entryId !== undefined
            ? await this.historyEntry(context, action.entryId)
            : (await this.historyTarget(context, action.kind as "back" | "forward")).entry;
          await context.send("Page.navigateToHistoryEntry", { entryId: entry.id });
        });
      default: return await this.interact(target, tab, context, action);
    }
  }

  /**
   * 发调试命令的上下文。`stopped` 是这一轮已经结束时报的错误码：动作报 turn_stopped，画中画的预览报 preview_unavailable。
   */
  private contextFor(target: ChromeActionTarget, epoch: number, stopped: ExternalBrowserErrorCode = "turn_stopped"): CdpContext {
    return {
      send: async (method, params) => {
        // 动作已被停止：后续命令一律不再发，免得停止之后页面上还在被点（报 turn_stopped，不是用户点了「取消」）
        if (this.epochOf(target.conversationId) !== epoch) throw new ExternalBrowserError(stopped);
        // 记下本轮对这个标签发过调试命令（发出即算：命令失败时调试器多半也已挂上），画中画的预览据此判断能不能补截
        this.tab(target.tabId).debugged = { conversationId: target.conversationId, epoch, title: target.title };
        return await this.channel.debuggerSend({
          conversationId: target.conversationId, title: target.title, tabId: target.tabId,
          method, ...(params ? { params } : {}),
        });
      },
      // 通道出的问题（超时、被取消、命令被禁止、标签页没了……）不能吞；Chrome 自己拒绝某条命令（节点没了）才按各步骤的语义处理
      isFatal: (error) => error instanceof ExternalBrowserError && error.code !== "command_failed",
    };
  }

  private failureEnvelope(error: unknown): Result<never> {
    if (error instanceof ActionFailure) {
      return err({
        code: error.code,
        ...(error.detailMessage ? { message: error.detailMessage } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    if (error instanceof ExternalBrowserError) {
      return err({ code: error.code, ...(Object.keys(error.params).length ? { params: error.params } : {}) });
    }
    return err({ code: "command_failed", message: error instanceof Error ? error.message : String(error) });
  }

  // —— 读 ——

  private async snapshot(target: ChromeActionTarget, tab: TabState, context: CdpContext) {
    const { nodes, frames } = await fetchAxTrees(context);
    const result = buildSnapshot(target.tabId, tab.generation, nodes, frames);
    tab.table = result.table;
    return { text: result.text, generation: tab.generation };
  }

  /**
   * 截图：Chrome 端用 `clip.scale` 按比例缩放，最长边不超过 1568（设备像素），JPEG、质量 80。
   * CSS 尺寸与滚动偏移来自布局指标，设备像素比来自页面；取不到设备像素比时按 1 算。
   * - 视口：clip 从 `cssVisualViewport.pageX/pageY` 开始（clip 是页面坐标，固定 0,0 在页面滚动后会截出白图）；
   *   成功后成为这个标签的坐标参照；
   * - 整页：`captureBeyondViewport`，clip 取整页 CSS 尺寸；
   * - 区域：在参照截图上框一块，放大到区域的 4 倍 CSS 像素（scale 乘在设备像素比之上）。
   */
  private async screenshot(context: CdpContext, tab: TabState, action: Extract<Parsed, { kind: "screenshot" }>) {
    const metrics = await this.layout(context);
    const ratio = await this.devicePixelRatio(context);
    if (action.fullPage) {
      const page = metrics.content;
      if (!page) throw new ActionFailure("command_failed", undefined, "content size unavailable");
      const scale = Math.min(1, SCREENSHOT_MAX_EDGE / (Math.max(page.width, page.height) * ratio));
      const shot = await this.capture(context, { x: 0, y: 0, width: page.width, height: page.height, scale }, ratio, true);
      return { ...shot, kind: "fullPage", scale: Number((shot.width / page.width).toFixed(3)), pageWidth: page.width, pageHeight: page.height };
    }
    if (action.region) {
      const region = toCssRegion(tab.reference, action.region, metrics.viewport);
      if (!region.ok) throw coordinateFailure(region.code);
      const scale = Math.min(REGION_ZOOM / ratio, SCREENSHOT_MAX_EDGE / (Math.max(region.width, region.height) * ratio));
      const clip = { x: metrics.pageX + region.x, y: metrics.pageY + region.y, width: region.width, height: region.height, scale };
      const shot = await this.capture(context, clip, ratio, false);
      return { ...shot, kind: "region", scale: Number((shot.width / region.width).toFixed(3)) };
    }
    const { shot, cssWidth, cssHeight } = await this.viewportShot(context, { metrics, ratio });
    // 截图成功才更新参照（失败、整页、区域都不动它）
    tab.reference = { imageWidth: shot.width, imageHeight: shot.height, cssWidth, cssHeight };
    // 截图像素 / CSS 像素，模型据此知道图上的距离与页面尺度的换算关系
    return { ...shot, kind: "viewport", scale: Number((shot.width / cssWidth).toFixed(3)) };
  }

  /**
   * 视口截图：clip 从页面滚动偏移开始、取 CSS 视口大小，最长边按设备像素不超过 1568。只截图，不动坐标参照，
   * 由调用方决定要不要把它记成参照（模型的视口截图记，画中画的预览不记）。布局指标与设备像素比没给时现取。
   */
  private async viewportShot(
    context: CdpContext,
    known?: { metrics: LayoutMetrics; ratio: number },
  ): Promise<{ shot: { dataUrl: string; width: number; height: number }; cssWidth: number; cssHeight: number }> {
    const metrics = known?.metrics ?? await this.layout(context);
    const ratio = known?.ratio ?? await this.devicePixelRatio(context);
    const { width: cssWidth, height: cssHeight } = metrics.viewport;
    const scale = Math.min(1, SCREENSHOT_MAX_EDGE / (Math.max(cssWidth, cssHeight) * ratio));
    const shot = await this.capture(context, { x: metrics.pageX, y: metrics.pageY, width: cssWidth, height: cssHeight, scale }, ratio, false);
    return { shot, cssWidth, cssHeight };
  }

  /** 发截图命令；图片像素 = clip 宽高 × scale × 设备像素比。 */
  private async capture(
    context: CdpContext,
    clip: { x: number; y: number; width: number; height: number; scale: number },
    ratio: number,
    beyondViewport: boolean,
  ): Promise<{ dataUrl: string; width: number; height: number }> {
    const response = await context.send("Page.captureScreenshot", {
      format: "jpeg", quality: SCREENSHOT_QUALITY, clip,
      ...(beyondViewport ? { captureBeyondViewport: true } : {}),
    }) as { data?: unknown };
    if (typeof response?.data !== "string" || !response.data) throw new ActionFailure("command_failed", undefined, "empty screenshot");
    return {
      dataUrl: `data:image/jpeg;base64,${response.data}`,
      width: Math.round(clip.width * clip.scale * ratio),
      height: Math.round(clip.height * clip.scale * ratio),
    };
  }

  /** 布局指标里的 CSS 视口、页面滚动偏移与整页尺寸；视口缺失说明页面状态不对，按命令失败报。 */
  private async layout(context: CdpContext): Promise<LayoutMetrics> {
    const metrics = await context.send("Page.getLayoutMetrics") as Record<string, Record<string, unknown> | undefined>;
    const viewport = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
    const cssWidth = viewport?.clientWidth;
    const cssHeight = viewport?.clientHeight;
    if (typeof cssWidth !== "number" || typeof cssHeight !== "number" || !(cssWidth > 0) || !(cssHeight > 0)) {
      throw new ActionFailure("command_failed", undefined, "viewport size unavailable");
    }
    const content = metrics?.cssContentSize ?? metrics?.contentSize;
    const contentWidth = content?.width;
    const contentHeight = content?.height;
    return {
      viewport: { width: cssWidth, height: cssHeight },
      pageX: typeof viewport?.pageX === "number" ? viewport.pageX : 0,
      pageY: typeof viewport?.pageY === "number" ? viewport.pageY : 0,
      content: typeof contentWidth === "number" && contentWidth > 0 && typeof contentHeight === "number" && contentHeight > 0
        ? { width: contentWidth, height: contentHeight }
        : null,
    };
  }

  private async devicePixelRatio(context: CdpContext): Promise<number> {
    try {
      const value = await evaluateValue(context, "window.devicePixelRatio");
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    } catch (error) {
      if (context.isFatal(error)) throw error;
    }
    return 1;
  }

  /**
   * 坐标（参照截图上的像素）→ CSS 像素。视口在执行时现读：截图之后视口变了（窗口缩放）旧图就对不上页面，
   * 报 screenshot_required 让模型重截；超出参照截图报 coordinate_out_of_range。不做遮挡检查。
   */
  private async coordinate(context: CdpContext, tab: TabState, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
    const { viewport } = await this.layout(context);
    const converted = toCssPoint(tab.reference, point, viewport);
    if (!converted.ok) throw coordinateFailure(converted.code);
    return { x: converted.x, y: converted.y };
  }

  // —— 导航 ——

  private async startNavigation(context: CdpContext, url: string): Promise<void> {
    const response = await context.send("Page.navigate", { url }) as { errorText?: unknown };
    const errorText = response?.errorText;
    // ERR_ABORTED 不是失败：页面在加载中途自己跳转（登录重定向、SPA 路由）或触发下载时都会报它，
    // 此时导航仍在进行或已转成下载，等它停下来再汇报停在了哪
    if (typeof errorText === "string" && errorText && !errorText.endsWith("ERR_ABORTED")) {
      throw new ActionFailure("navigation_failed", undefined, errorText);
    }
  }

  /** 页面此刻的实际站点；和审批时确认的不一致就不执行（页面可能在审批等待期间自己跳了站）。 */
  private async assertSite(context: CdpContext, expectedOrigin: string): Promise<void> {
    const tree = await context.send("Page.getFrameTree") as { frameTree?: { frame?: { url?: unknown } } };
    const url = tree?.frameTree?.frame?.url;
    let actual: string | null = null;
    try { actual = typeof url === "string" ? new URL(url).origin : null; } catch { actual = null; }
    if (actual !== expectedOrigin) throw new ActionFailure("page_navigated");
  }

  /** 按审批时查到的记录 ID 取那条历史记录；已经不存在就 no_history，不跳到别的记录。 */
  private async historyEntry(context: CdpContext, entryId: number) {
    const history = await context.send("Page.getNavigationHistory") as { entries?: { id: number; url: string }[] };
    const entry = history?.entries?.find(item => item.id === entryId);
    if (!entry) throw new ActionFailure("no_history");
    return entry;
  }

  /** 当前历史条目前后的那一条；没有就 no_history，不假装成功。 */
  private async historyTarget(context: CdpContext, direction: "back" | "forward") {
    const history = await context.send("Page.getNavigationHistory") as {
      currentIndex?: number; entries?: { id: number; url: string; title?: string }[];
    };
    const index = (history?.currentIndex ?? -1) + (direction === "back" ? -1 : 1);
    const entry = history?.entries?.[index];
    if (!entry || typeof history.currentIndex !== "number") throw new ActionFailure("no_history");
    return { entry, history };
  }

  /**
   * 导航类动作（按网址、前进后退、刷新）的统一收尾：
   * 命令发出后旧编号整批作废（页面一跳转旧编号也会被事件作废，这里是同步保证返回前已作废）；弹出「离开此网站？」之类的对话框就立即带着它返回，不干等加载；
   * 否则等新页面加载完（15 秒封顶，超时如实交回当时状态），再报告停在了哪。
   */
  private async navigate(tab: TabState, context: CdpContext, start: () => Promise<void>) {
    const before = tab.navigations;
    try {
      await this.interrupting(tab, start);
      // 命令发出后旧编号整批作废；命令失败（没有历史、地址打不开）或被「离开此网站？」拦下时页面没变，编号保留
      this.invalidate(tab);
    } catch (error) {
      if (!(error instanceof DialogInterrupt)) throw error;
    }
    if (!tab.dialog) {
      // 命令返回和「主框架跳转」事件到达的先后不保证：给事件一点到达时间，之后再等加载完成
      await this.waitUntil(tab, () => tab.navigations !== before || tab.dialog !== null, NAVIGATION_START_WAIT_MS);
      if (!tab.dialog) await this.waitUntil(tab, () => !this.isLoading(tab) || tab.dialog !== null, BROWSER_AGENT_WAIT_TIMEOUT_MS);
    }
    if (tab.dialog) return { dialog: tab.dialog };
    const history = await context.send("Page.getNavigationHistory") as {
      currentIndex?: number; entries?: { url: string; title?: string }[];
    };
    const current = history?.entries?.[history.currentIndex ?? -1];
    return { url: current?.url ?? "", title: current?.title ?? "", ...this.extras(tab) };
  }

  /** 对话框弹出会卡住发往页面的命令：命令和「弹出对话框」竞速，对话框先到就放弃等命令（后续错误一律吞掉）。 */
  private async interrupting<T>(tab: TabState, start: () => Promise<T>): Promise<T | undefined> {
    // 对话框已经在了就不再往页面发命令（发了也只会被扩展以 dialog_pending 拒绝）
    if (tab.dialog) throw new DialogInterrupt();
    const command = start();
    command.catch(() => {});
    let release = () => {};
    const dialogOpened = new Promise<"dialog">((resolve) => {
      const check = () => { if (tab.dialog) resolve("dialog"); };
      tab.changed.add(check);
      release = () => tab.changed.delete(check);
    });
    try {
      const winner = await Promise.race([command, dialogOpened]);
      if (winner === "dialog") throw new DialogInterrupt();
      return winner;
    } finally { release(); }
  }

  /**
   * 关页：走 Page.close（页面自己的 beforeunload 流程），而不是扩展的 tabs.remove——
   * 后者遇到未保存内容会弹「离开此网站？」后一直不返回，拖断整条连接。
   * 命令一返回页面就开始关；没有未保存内容 → 扩展随后转发「目标已关闭」；有 → 弹出对话框、页面保留，
   * 这次关闭不算成功，把对话框交给模型（chrome_dialog 选 accept 才会真的离开，且要用户批准）。
   */
  private async closePage(target: ChromeActionTarget, tab: TabState, context: CdpContext) {
    // 已经有对话框没处理：不再往页面发命令，先让模型处理它
    if (tab.dialog) return { closed: false, dialog: tab.dialog };
    tab.closed = false;
    try {
      await this.interrupting(tab, () => context.send("Page.close"));
    } catch (error) {
      if (!(error instanceof DialogInterrupt)) throw error;
    }
    if (!tab.dialog && !tab.closed) await this.waitUntil(tab, () => tab.closed || tab.dialog !== null, CLOSE_CONFIRM_WAIT_MS);
    if (tab.closed && !tab.dialog) {
      // 页面没了，它的编号表和状态也没有意义了
      this.tabs.delete(target.tabId);
      return { closed: true };
    }
    // 弹出了对话框，或者既没弹窗也没看到页面关闭：如实报没关掉
    return { closed: false, ...(tab.dialog ? { dialog: tab.dialog } : {}) };
  }

  // —— 等待 ——

  private async waitFor(tab: TabState, context: CdpContext, action: Extract<Parsed, { kind: "wait" }>) {
    const deadline = this.now() + BROWSER_AGENT_WAIT_TIMEOUT_MS;
    if (action.until === "load") {
      const loaded = await this.waitUntil(tab, () => !this.isLoading(tab), BROWSER_AGENT_WAIT_TIMEOUT_MS);
      if (!loaded) throw new ActionFailure("wait_timeout");
      return null;
    }
    const expression = textPresentExpression(action.text);
    while (this.now() < deadline) {
      try {
        if (await evaluateValue(context, expression) === true) return null;
      } catch (error) {
        // 通道出了问题（超时、被取消、标签页没了）不是「还没出现」：继续轮询只会每轮再等满一个时限
        if (context.isFatal(error)) throw error;
        // 导航中途执行脚本会失败，属于等待期间的正常状态，继续轮询
      }
      await new Promise<void>(resolve => setTimeout(resolve, WAIT_POLL_INTERVAL_MS));
    }
    throw new ActionFailure("wait_timeout");
  }

  // —— 交互 ——

  private entryFor(tab: TabState, target: ChromeActionTarget, ref: string): BrowserRefEntry {
    const found = lookupRef(tab.table, target.tabId, ref);
    if (found.ok) return found.entry;
    throw new ActionFailure(found.code === "no-snapshot" ? "no_snapshot" : found.code === "wrong-tab" ? "ref_wrong_tab" : "ref_unknown");
  }

  /** 取点击坐标（滚进视口 + 遮挡检测）；节点没了 / 被挡住按内置的错误码返回。 */
  private async pointOf(context: CdpContext, entry: BrowserRefEntry) {
    const located = await locateTarget(context, entry.backendDOMNodeId);
    if (located.kind === "stale") throw new ActionFailure("node_stale");
    if (located.kind === "occluded") throw new ActionFailure("element_occluded", { blockedBy: located.blockedBy });
    return located.point;
  }

  /** 编号与坐标二选一的落点：编号走「滚进视口 + 遮挡检测」，坐标按参照截图换算。 */
  private async pointerPoint(context: CdpContext, tab: TabState, target: ChromeActionTarget, action: Pointer) {
    return "ref" in action
      ? await this.pointOf(context, this.entryFor(tab, target, action.ref))
      : await this.coordinate(context, tab, { x: action.x, y: action.y });
  }

  /** 附在交互结果上的额外信息：动作期间弹出的对话框；没有就不出现这个键。 */
  private extras(tab: TabState): { dialog?: DialogInfo } {
    return tab.dialog ? { dialog: tab.dialog } : {};
  }

  private async interact(target: ChromeActionTarget, tab: TabState, context: CdpContext, action: Parsed): Promise<unknown> {
    const before = tab.navigations;
    let data: Record<string, unknown> | null = null;
    try {
      data = await this.performInput(target, tab, context, action);
      // 点击、按键可能引起跳转：给事件一点到达时间，跳转了就等新页面加载完再返回
      if (action.kind === "click" || action.kind === "press" || action.kind === "dialog" || action.kind === "select") {
        await this.waitUntil(tab, () => tab.navigations !== before || tab.dialog !== null, NAVIGATION_GRACE_MS);
        if (tab.navigations !== before && !tab.dialog) {
          await this.waitUntil(tab, () => !this.isLoading(tab) || tab.dialog !== null, BROWSER_AGENT_WAIT_TIMEOUT_MS);
        }
      }
    } catch (error) {
      if (!(error instanceof DialogInterrupt)) throw error;
    }
    const extras = this.extras(tab);
    return data || Object.keys(extras).length ? { ...(data ?? {}), ...extras } : null;
  }

  private async performInput(
    target: ChromeActionTarget, tab: TabState, context: CdpContext, action: Parsed,
  ): Promise<Record<string, unknown> | null> {
    const mouse = (point: { x: number; y: number }, fields: Record<string, unknown>) =>
      this.interrupting(tab, () => context.send("Input.dispatchMouseEvent", { ...fields, x: point.x, y: point.y }));
    const key = (fields: Record<string, unknown>) => this.interrupting(tab, () => context.send("Input.dispatchKeyEvent", fields));

    switch (action.kind) {
      case "click": {
        const point = await this.pointerPoint(context, tab, target, action);
        // 双击不是发两次单击：Chromium 靠 clickCount 递增识别连击，第二下要带 clickCount: 2
        for (let count = 1; count <= action.clickCount; count += 1) {
          const base = { button: action.button, clickCount: count };
          await mouse(point, { type: "mousePressed", ...base });
          await mouse(point, { type: "mouseReleased", ...base });
        }
        return null;
      }
      case "hover": {
        const point = await this.pointerPoint(context, tab, target, action);
        await mouse(point, { type: "mouseMoved" });
        return null;
      }
      case "fill": {
        const point = await this.pointOf(context, this.entryFor(tab, target, action.ref));
        // 三击一步做两件事——建立文档焦点、选中输入框全部内容，正是真人清空重填的动作（不能用 DOM.focus：
        // 它建立不了文档焦点，Input.insertText 依赖文档焦点）。clickCount 是「连击的第几下」，一组按下 / 抬起就够
        await mouse(point, { type: "mousePressed", button: "left", clickCount: 3 });
        await mouse(point, { type: "mouseReleased", button: "left", clickCount: 3 });
        await this.selectAll(context, key);
        if (action.text) {
          // 有选中内容时 insertText 是替换，正是要的语义
          await this.interrupting(tab, () => context.send("Input.insertText", { text: action.text }));
        } else {
          // 空串表示清空：用退格比 insertText("") 更确定
          await key({ type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
          await key({ type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
        }
        return null;
      }
      case "type": {
        // 不带编号时直接输入到当前焦点，不点击、不查元素
        if (action.ref !== undefined) {
          const point = await this.pointOf(context, this.entryFor(tab, target, action.ref));
          await mouse(point, { type: "mousePressed", button: "left", clickCount: 1 });
          await mouse(point, { type: "mouseReleased", button: "left", clickCount: 1 });
          // 光标移到末尾：单击落在文本中间时，接着输入会插在中间
          await key({ type: "keyDown", key: "End", code: "End", windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
          await key({ type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
        }
        for (const char of action.text) {
          if (char === "\n") {
            await key({ type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r" });
            await key({ type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            continue;
          }
          // 带 text 的 keyDown 会由 Chromium 自动补出 keypress 与 input，不必再发 char 事件
          await key({ type: "keyDown", key: char, text: char, unmodifiedText: char });
          await key({ type: "keyUp", key: char });
        }
        return null;
      }
      case "select": {
        const entry = this.entryFor(tab, target, action.ref);
        const outcome = await selectOption(context, entry.backendDOMNodeId, action.value);
        if (outcome.kind === "stale") throw new ActionFailure("node_stale");
        if (outcome.kind === "empty") throw new ActionFailure("command_failed", undefined, "empty result");
        if (outcome.kind === "not-select") throw new ActionFailure("not_select");
        if (outcome.kind === "not-found") throw new ActionFailure("option_not_found", { options: outcome.options });
        return { selected: outcome.selected };
      }
      case "upload": {
        // 与内置一致，先在本机检查文件存在——DOM.setFileInputFiles 对不存在的路径不报错，
        // 表单会静默拿到一个空文件；文件由 Chrome 按路径读取，站点与上传权限已由工具层核对
        const entry = this.entryFor(tab, target, action.ref);
        const missing = action.paths.find((path) => !existsSync(path));
        if (missing !== undefined) throw new ActionFailure("file_not_found", { path: missing });
        // 目标不是 <input type="file"> 时 Chrome 直接报错，按命令失败交回
        await this.interrupting(tab, () => context.send("DOM.setFileInputFiles", {
          files: action.paths,
          backendNodeId: entry.backendDOMNodeId,
        }));
        return null;
      }
      case "press": {
        // 按键作用于页面当前焦点，不带坐标；通常要跟在一次 click 或 fill 之后
        const definition = KEY_DEFINITIONS[action.key];
        const modifiers = action.modifiers.reduce((bits, name) => bits | MODIFIER_BITS[name], 0);
        // Ctrl / Alt / Meta 组合键不产生字符；Shift 组合照常带 text
        const producesText = definition.text !== undefined && !action.modifiers.some(name => name !== "shift");
        const common = {
          key: definition.key, code: definition.code, windowsVirtualKeyCode: definition.keyCode,
          nativeVirtualKeyCode: definition.keyCode, modifiers,
        };
        await key({ type: "keyDown", ...common, ...(producesText ? { text: definition.text } : {}) });
        await key({ type: "keyUp", ...common });
        return null;
      }
      case "scroll": {
        // 滚轮事件作用于指针所在的元素：给了落点按参照截图换算，不给取视口中心，滚的才是主内容
        const point = action.x !== undefined && action.y !== undefined
          ? await this.coordinate(context, tab, { x: action.x, y: action.y })
          : await viewportCenter(context);
        await mouse(point, { type: "mouseWheel", deltaX: action.deltaX, deltaY: action.deltaY });
        return null;
      }
      case "drag": {
        // 移到起点 → 按下 → 分步移动（按住左键）→ 松开，网页原生拖放也靠这一套完成；
        // 起点、终点分别校验，任何一个不合格都一个鼠标事件不发。扩展按 buttons 判断拖动途中不逐步等光标动画
        const start = await this.coordinate(context, tab, { x: action.fromX, y: action.fromY });
        const end = await this.coordinate(context, tab, { x: action.toX, y: action.toY });
        await mouse(start, { type: "mouseMoved" });
        // 按下之后任何一步出错，finally 尽力补发一次松开；停止时由 endTurn 立刻补发（见 holdButton）
        const held = this.holdButton(target, start);
        try {
          await mouse(start, { type: "mousePressed", button: "left", buttons: 1, clickCount: 1 });
          for (let step = 1; step <= DRAG_STEPS; step += 1) {
            await new Promise<void>(resolve => setTimeout(resolve, DRAG_STEP_INTERVAL_MS));
            const point = { x: start.x + (end.x - start.x) * step / DRAG_STEPS, y: start.y + (end.y - start.y) * step / DRAG_STEPS };
            held.moveTo(point);
            await mouse(point, { type: "mouseMoved", button: "left", buttons: 1 });
          }
          await mouse(end, { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1 });
          held.released();
        } finally {
          held.release();
        }
        return null;
      }
      case "dialog": {
        const params = { accept: action.dialogAction === "accept", ...(action.dialogAction === "accept" && action.text !== undefined ? { promptText: action.text } : {}) };
        await context.send("Page.handleJavaScriptDialog", params);
        // 命令已成功：不等 Closed 事件，免得事件晚到时下一个动作还以为对话框在
        tab.dialog = null;
        return null;
      }
      default: return invalidParams();
    }
  }

  /**
   * 登记一次按着左键的拖拽。返回的三个方法：
   * - moveTo：记下鼠标此刻在哪（补发松开就落在这里）；
   * - released：正常松开了，之后什么都不补；
   * - release：还没松开就补发一次（只发一次，发不出去也不报错）——拖拽出错时在 finally 里调，停止时由 endTurn 调。
   * 补发不经 contextFor 的轮次核对直接交给通道：停止时轮次已经过期，正是要在扩展收到 turn.end 之前把松开送到。
   */
  private holdButton(target: ChromeActionTarget, point: { x: number; y: number }) {
    let at = point;
    let done = false;
    const group = this.heldButtons.get(target.conversationId) ?? new Set<() => void>();
    this.heldButtons.set(target.conversationId, group);
    const release = () => {
      if (done) return;
      done = true;
      group.delete(release);
      try {
        void this.channel.debuggerSend({
          conversationId: target.conversationId, title: target.title, tabId: target.tabId,
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseReleased", x: at.x, y: at.y, button: "left", buttons: 0, clickCount: 1 },
        }).catch(() => {});
      } catch {
        // 通道同步抛错（没连着等）同样吞掉：补发失败不能盖掉原来的错误
      }
    };
    group.add(release);
    return {
      moveTo: (next: { x: number; y: number }) => { at = next; },
      released: () => { done = true; group.delete(release); },
      release,
    };
  }

  /**
   * 向当前焦点元素下发 `selectAll` 编辑命令：走 `commands` 字段而不是 Ctrl/Cmd+A，
   * 修饰键组合在 macOS 上由菜单层翻译，调试协议到不了那里；`commands` 直接交给渲染进程的编辑器执行。
   * 失败不阻断（三击已经选中了普通输入框的内容），通道级错误除外。
   */
  private async selectAll(context: CdpContext, key: (fields: Record<string, unknown>) => Promise<unknown>): Promise<void> {
    try {
      await key({ type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, commands: ["selectAll"] });
      await key({ type: "keyUp", key: "a", code: "KeyA" });
    } catch (error) {
      if (context.isFatal(error) || error instanceof DialogInterrupt) throw error;
    }
  }
}
