/**
 * Agent 对内置浏览器的控制层。
 *
 * 走 `webContents.debugger` 的进程内 CDP，不开任何调试端口：一旦开
 * `--remote-debugging-port`，`http://localhost:<port>/json` 一个无认证 GET 就会
 * 返回全部 target，主窗口（持有 preload、IPC 与用户全部数据）与 Guest 并列其中。
 *
 * 目标解析一律经 `BrowserGuestManager.resolveManagedGuest`：`webContents.fromId`
 * 能拿到应用里任意 WebContents，白名单是唯一挡住「把 CDP 命令打到主窗口」的东西。
 */

import { existsSync } from "node:fs";
import type { NativeImage, WebContents } from "electron";
import type { BrowserGuestManager } from "./browser-guest-manager.js";
import { screenshotTargetWidth } from "./screenshot-bitmap.js";
import { err, ok, type IpcErrorPayload, type Result } from "@shared/ipc/result";
import type { BrowserGuestEvent } from "@shared/browser/browser-guest-events";
import { browserGuestIpc } from "@shared/ipc/browser-guest";
import type {
  BrowserAgentActionResult,
  BrowserAgentDialogInfo,
  BrowserAgentNavigationResult,
  BrowserAgentScreenshot,
} from "@shared/ipc/browser-agent";
import { isBrowserRecord } from "@shared/browser/browser-schema";
import { normalizeSiteOrigin, siteOriginOf } from "@shared/browser/browser-site-origin";
import { emit } from "../ipc/handle.js";
import { buildSnapshot } from "@shared/browser/agent/browser-ax-snapshot";
import {
  evaluateValue,
  fetchAxTrees,
  locateTarget,
  selectOption,
  textPresentExpression,
  viewportCenter,
  type CdpContext,
} from "./cdp-actions.js";
import { BROWSER_READ_SCRIPT } from "@shared/browser/agent/browser-read-script";
import {
  invalidateRefTable,
  lookupRef,
  type BrowserRefEntry,
  type BrowserRefTable,
} from "@shared/browser/agent/browser-ref-table";
import {
  BrowserCommandTimeoutError,
  withCommandTimeout,
} from "@shared/browser/agent/browser-command-timeout";
import {
  VIEWPORT_TOLERANCE_PX,
  sameViewportSize,
  toCssPoint,
  toCssRegion,
  type CoordinateErrorCode,
  type ScreenshotReference,
} from "@shared/browser/agent/browser-coordinates";
import { AGENT_CURSOR_STYLE } from "@shared/browser/agent/agent-overlay-style";
import {
  BROWSER_AGENT_COMMAND_TIMEOUT_MS,
  BROWSER_AGENT_WAIT_TIMEOUT_MS,
  type BrowserAgentClickAction,
  type BrowserAgentDragAction,
  type BrowserAgentFillAction,
  type BrowserAgentHoverAction,
  type BrowserAgentKey,
  type BrowserAgentNavigateAction,
  type BrowserAgentPointer,
  type BrowserAgentPressAction,
  type BrowserAgentRefAction,
  type BrowserAgentRegion,
  type BrowserAgentScreenshotAction,
  type BrowserAgentScrollAction,
  type BrowserAgentSelectAction,
  type BrowserAgentTarget,
  type BrowserAgentTypeAction,
  type BrowserAgentUploadAction,
  type BrowserAgentWaitAction,
} from "@shared/browser/agent/browser-agent-ipc-params";

/**
 * 每个 Guest 的网页弹窗状态。
 *
 * 弹窗事件只在挂着调试连接、开了 Page 域时才收得到，所以这里记的是「挂着调试器期间看到的」；
 * 断开调试连接后不再收到事件，状态随之清空，免得下一轮拿着过期的弹窗挡住动作。
 */
interface GuestDialogState {
  /** 当前挂着、用户还没点掉的弹窗；null 表示没有。「离开此网站？」不记。 */
  open: BrowserAgentDialogInfo | null;
  /** 在途命令登记的回调：弹窗一出现就叫醒它们，不再干等被弹窗阻塞的命令。 */
  waiters: Set<() => void>;
}

/**
 * 动作进行中页面弹出了网页弹窗。
 *
 * 弹窗把页面阻塞住，发往页面的命令要等弹窗处理完才返回（真实 Chromium 的行为）；
 * 与其干等到命令时限再断开调试连接，不如立刻停下、把弹窗如实交回。
 */
class DialogInterruption extends Error {
  constructor(readonly dialog: BrowserAgentDialogInfo) {
    super("javascript dialog opened");
  }
}

/** 每个 Agent 标签的 CDP 会话状态。 */
interface AgentTabState {
  guestId: number;
  table: BrowserRefTable | null;
  /** 与 table 分开存：table 为 null（尚未 snapshot）时代数也要能递增。 */
  generation: number;
  /**
   * 这个标签最近一次成功的视口截图，坐标动作与区域截图按它换算成 CSS 像素。
   * 只在本次运行的内存里：标签重建（换了 Guest）或关闭时随状态一起丢掉；整页、区域截图与截图失败都不更新它。
   */
  reference: ScreenshotReference | null;
}

/** 已换算成 CSS 像素的落点，或要交回的失败。 */
type PointResolution =
  | { ok: true; guest: WebContents; state: AgentTabState; point: { x: number; y: number } }
  | { ok: false; error: Result<never> };

/** CSS 视口尺寸。 */
type CssSize = { width: number; height: number };

/**
 * DOM 键名 → Electron `sendInputEvent` 的 keyCode。
 *
 * 按键走 `sendInputEvent` 而不是 CDP `Input.dispatchKeyEvent`：后者要求页面持有
 * 文档焦点（`document.hasFocus()`），而 `DOM.focus` 只改 activeElement 建立不了
 * 文档焦点，模型又可能没先点过任何元素。`sendInputEvent` 在冷状态下实测可送达。
 *
 * 键名两侧不一致：DOM 是 ArrowUp/ArrowDown，Electron 的 Accelerator 是 Up/Down。
 */
const ELECTRON_KEY_CODES: Record<BrowserAgentKey, string> = {
  Enter: "Enter",
  Tab: "Tab",
  Escape: "Escape",
  Backspace: "Backspace",
  Delete: "Delete",
  Space: "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

/** 截图压缩档位，与 agent-browser 的默认值对齐；base64 大图进上下文成本很高。 */
const SCREENSHOT_QUALITY = 80;
/**
 * 截图最长边上限（设备像素）。
 *
 * 这个数是模型侧的降采样阈值：超过它只是白白多传字节，低于它的像素不浪费。
 * 长页面（长边远超上限）仍会被缩，普通视口在 Retina 下则原样保留两倍像素。
 */
const SCREENSHOT_MAX_EDGE = 1_568;
/**
 * 画面拷贝的重试次数与间隔。
 *
 * 实测十轮里两轮首拷以 UnknownVizError 失败、重试一次全部成功，没有一轮用到第三次；
 * 第三次是留的余量，最坏代价是多等一个间隔。
 */
const SCREENSHOT_RETRY_ATTEMPTS = 3;
const SCREENSHOT_RETRY_DELAY_MS = 50;
const WAIT_POLL_INTERVAL_MS = 200;
/**
 * 等视口到位（参考 Codex 的做法）：每 16 毫秒读一次，最多等 1 秒，到时间照常往下走。
 * 用在三处：整页截图撑大之后、撑大复原之后，以及 armed 命令执行之前——
 * webview 换了尺寸要过一阵才同步到 guest，不等的话会截出旧尺寸甚至 0 宽的空图，坐标也按旧视口换算。
 */
const CAPTURE_SURFACE_POLL_MS = 16;
const CAPTURE_SURFACE_WAIT_MS = 1_000;
/**
 * 整页截图判「撑到位」时，宽度允许比目标少这么多（CSS 像素）：页面常驻一条竖向滚动条时，布局视口的宽度
 * 比 webview 窄一条滚动条。取 17：Windows 经典滚动条 17px、macOS 常显滚动条 15px，取较大的那个
 * （平台默认宽度，未在本项目实测）；覆盖层滚动条不占宽度，不受影响。
 */
const SCROLLBAR_ALLOWANCE_PX = 17;
/**
 * 拖拽的分步：移到起点、按下之后分这么多步移到终点，每步间隔这么久。
 * 取实验时用过的 8 步、16 毫秒（画布、滑块、网页原生拖放在两边都验证过），没有更细的依据。
 */
const DRAG_STEPS = 8;
const DRAG_STEP_INTERVAL_MS = 16;


type AgentError =
  | "browser_agent_guest_unavailable"
  | "browser_agent_debugger_failed"
  | "browser_agent_no_snapshot"
  | "browser_agent_ref_unknown"
  | "browser_agent_ref_wrong_tab"
  | "browser_agent_node_stale"
  | "browser_agent_element_occluded"
  | "browser_agent_not_select"
  | "browser_agent_option_not_found"
  | "browser_agent_file_not_found"
  | "browser_agent_navigation_failed"
  | "browser_agent_wait_timeout"
  | "browser_agent_command_timeout"
  | "browser_agent_command_failed"
  // 后退 / 前进没有历史；网页弹窗挂着、动作被挡
  | "browser_agent_no_history"
  | "browser_agent_dialog_pending"
  // 审批之后、执行之前页面跳到了别的站点（核对 expectedOrigin）
  | "browser_agent_page_navigated"
  // 坐标动作 / 区域截图——没有视口截图参照或视口变了、坐标超出参照截图
  | "browser_agent_screenshot_required"
  | "browser_agent_coordinate_out_of_range";

/** 命令失败的结果：错误码之外的 details / message 由 IPC 原样交给模型，帮它决定下一步。 */
function agentError(code: AgentError, options: Omit<IpcErrorPayload, "code"> = {}): Result<never> {
  return err({ code, ...options });
}

/**
 * 审批之后、执行之前页面可能已经自己跳走（点链接、重定向、脚本跳转）。渲染进程把审批时的站点
 * 随命令下发，这里按页面当前地址再比一次（两边都规范化：大小写、默认端口），对不上就不执行——
 * 否则用户允许的是 A 站，动作却落在了 B 站上。
 * expectedOrigin 为 null 表示审批时页面没有站点，执行时也必须仍然没有；不出现则不核对。
 */
function pageNavigatedAway(guest: WebContents, expectedOrigin: string | null | undefined): Result<never> | null {
  if (expectedOrigin === undefined) return null;
  return siteMatches(siteOriginOf(guest.getURL()), expectedOrigin) ? null : agentError("browser_agent_page_navigated");
}

/** 实际站点是否就是审批时的那个；审批时为 null（没有站点）就要求实际也没有站点。 */
function siteMatches(actual: string | null, expected: string | null): boolean {
  if (expected === null) return actual === null;
  const normalized = normalizeSiteOrigin(expected);
  return normalized !== null && actual === normalized;
}

/** 坐标换算的失败 → 主进程错误码（两个码都不是「停下来问用户」，模型重截或改坐标就能继续）。 */
function coordinateError(code: CoordinateErrorCode): Result<never> {
  return code === "screenshot_required"
    ? agentError("browser_agent_screenshot_required")
    : agentError("browser_agent_coordinate_out_of_range");
}

/** 前进 / 后退会去到的那条历史记录；没有可去的记录返回 null。 */
function historyEntry(guest: WebContents, direction: "back" | "forward"): { url: string; title: string } | null {
  const history = guest.navigationHistory;
  if (direction === "back" ? !history.canGoBack() : !history.canGoForward()) return null;
  const entry = history.getEntryAtIndex(history.getActiveIndex() + (direction === "back" ? -1 : 1));
  return entry ? { url: entry.url, title: entry.title } : null;
}

export class BrowserAgentController {
  private readonly tabs = new Map<string, AgentTabState>();
  /**
   * 已挂过导航与销毁监听的 Guest。
   *
   * 超时会断开调试连接，下一条命令再重新附加；监听若跟着「每次附加」挂，断开重连几次
   * 就挂几份，一次跳转会把元素引用作废好几代。同一个 Guest 经 `webContents.fromId`
   * 拿到的是同一个对象（实测），可以直接按对象去重，Guest 被回收后记录自动释放。
   */
  private readonly observedGuests = new WeakSet<WebContents>();
  /** 网页弹窗按 Guest 记：弹窗属于页面，标签被重建（换了 Guest）后旧页面的弹窗自然不算数。 */
  private readonly dialogStates = new WeakMap<WebContents, GuestDialogState>();
  /** 当前开启了焦点模拟的 Guest（仅在单个输入动作期间置位，动作结束即关，避免后台页导航触发 Blink 空指针崩溃）。 */
  private readonly focusEmulated = new WeakSet<WebContents>();
  private readonly cdpCommandTimeoutMs: number;

  constructor(
    private readonly guests: BrowserGuestManager,
    options: { cdpCommandTimeoutMs?: number } = {},
  ) {
    this.cdpCommandTimeoutMs = options.cdpCommandTimeoutMs ?? BROWSER_AGENT_COMMAND_TIMEOUT_MS;
  }

  // —— 读 ——

  async snapshot(
    params: BrowserAgentTarget,
  ): Promise<Result<{ text: string; generation: number }>> {
    const session = this.openSession(params);
    if (!session.ok) return session.error;
    const { guest, state } = session;

    try {
      const { nodes, frames } = await fetchAxTrees(this.cdpContext(guest));
      const result = buildSnapshot(params.tabId, state.generation, nodes, frames);
      state.table = result.table;
      return ok({ text: result.text, generation: state.generation });
    } catch (error) {
      return this.failure(guest, "browser_agent_command_failed", error);
    }
  }

  async read(params: BrowserAgentTarget): Promise<Result<{ text: string }>> {
    const session = this.openSession(params);
    if (!session.ok) return session.error;

    try {
      // 执行的是这里写死的脚本，不是模型给的字符串——与暴露 eval 是两回事
      const text = await this.evaluate(session.guest, BROWSER_READ_SCRIPT);
      return ok({ text: typeof text === "string" ? text : "" });
    } catch (error) {
      return this.failure(session.guest, "browser_agent_command_failed", error);
    }
  }

  /**
   * 截图：不带参数截视口，fullPage 截整页，region 截参照截图上的一块。
   * 三种都按最长边 1568 缩小，结果写明 kind 与 scale（图片像素 / CSS 像素）。只有视口截图会成为坐标参照。
   * 标签为这次截图挪进了 armed 落点时，先等 guest 视口真正变到落点尺寸；截出空图按失败交回。
   */
  async screenshot(
    params: BrowserAgentScreenshotAction,
  ): Promise<Result<BrowserAgentScreenshot>> {
    // 画面本身由 capturePage 取，不经调试通道；但视口尺寸要在页面里取，得先建会话
    const session = this.openSession(params);
    if (!session.ok) return session.error;
    const { guest, state } = session;

    try {
      await this.settleArmedViewport(guest, params);
      if (params.fullPage) return await this.fullPageScreenshot(guest);
      if (params.region) return await this.regionScreenshot(guest, state, params.region);
      const image = await withCommandTimeout(
        this.capturePageWithRetry(guest),
        this.cdpCommandTimeoutMs,
        "capturePage",
      );
      if (isEmptyCapture(image)) return emptyCaptureError();
      // capturePage 产出设备像素（Retina 下为 CSS 的 2 倍），只压到模型侧的长边上限。
      // CSS 视口只用来算 scale 与记参照，不拿它缩图——那会把 Retina 的细节砍掉一半。
      const viewport = await this.cssViewport(guest);
      const encoded = encodeScreenshot(image);
      // 截图成功才更新参照（失败、整页、区域都不动它）；取不到视口尺寸时不记，坐标动作会要求重截
      if (viewport) {
        state.reference = { imageWidth: encoded.width, imageHeight: encoded.height, cssWidth: viewport.width, cssHeight: viewport.height };
      }
      return ok({
        dataUrl: encoded.dataUrl,
        kind: "viewport",
        width: encoded.width,
        height: encoded.height,
        // 截图像素 / CSS 像素，模型据此知道图上的距离与页面尺度的换算关系
        scale: roundScale(encoded.width / (viewport?.width ?? image.getSize().width)),
      });
    } catch (error) {
      return this.failure(guest, "browser_agent_command_failed", error);
    }
  }

  /**
   * 区域截图：在参照截图上框一块，换算成 CSS 矩形交给 capturePage(rect)。
   * 内置只能按设备像素裁（实测 CDP 带 scale > 1 截出的是平铺重复的错图），所以不放大，超过长边上限照常缩小。
   */
  private async regionScreenshot(
    guest: WebContents,
    state: AgentTabState,
    region: BrowserAgentRegion,
  ): Promise<Result<BrowserAgentScreenshot>> {
    const viewport = await this.cssViewport(guest);
    if (!viewport) return agentError("browser_agent_screenshot_required");
    const converted = toCssRegion(state.reference, region, viewport);
    if (!converted.ok) return coordinateError(converted.code);
    // capturePage 的矩形按整数 CSS 像素给：向外取整，保证框住整块区域
    const left = Math.floor(converted.x);
    const top = Math.floor(converted.y);
    const rect = {
      x: left,
      y: top,
      width: Math.max(1, Math.ceil(converted.x + converted.width) - left),
      height: Math.max(1, Math.ceil(converted.y + converted.height) - top),
    };
    const image = await withCommandTimeout(this.capturePageWithRetry(guest, rect), this.cdpCommandTimeoutMs, "capturePage");
    if (isEmptyCapture(image)) return emptyCaptureError();
    const encoded = encodeScreenshot(image);
    return ok({
      dataUrl: encoded.dataUrl,
      kind: "region",
      width: encoded.width,
      height: encoded.height,
      scale: roundScale(encoded.width / rect.width),
    });
  }

  /**
   * 整页截图：参考 Codex 的做法，临时撑大 webview。
   *
   * 1. 记下截图前的滚动位置——撑大后页面无处可滚，滚动位置会被重置为 0；
   * 2. 经宿主推撑大事件，渲染进程把 webview 撑到「整页尺寸与窗口取小」、容器透明（用户看不到撑大过程）；
   * 3. 每 16 毫秒读一次布局，视口撑到目标尺寸就截，最多等 1 秒、到时照截。目标取「整页尺寸」与「宿主窗口能容纳的尺寸」
   *    中较小的：页面比窗口大时视口永远到不了整页尺寸，一到窗口能容纳的尺寸就截，不白等满 1 秒；
   * 4. 推 size: null 复原，等视口回到原尺寸后用 scrollTo 恢复滚动位置。
   * 撑到的视口小于整页时结果带 truncated（窗口限制，超出部分不截、不拼接）。过程中出任何错，也一定复原尺寸与滚动位置。
   */
  private async fullPageScreenshot(guest: WebContents): Promise<Result<BrowserAgentScreenshot>> {
    const before = layoutMetrics(await this.cdp(guest, "Page.getLayoutMetrics"));
    if (!before.content || !before.viewport) return this.commandFailed("browser_agent_command_failed", "layout metrics unavailable");
    const page = { width: Math.ceil(before.content.width), height: Math.ceil(before.content.height) };
    const room = await this.hostWindowSize(guest);
    const target = room
      ? { width: Math.min(page.width, room.width), height: Math.min(page.height, room.height) }
      : page;
    const scroll = await this.scrollPosition(guest);
    this.sendCaptureSurface(guest, page);
    try {
      const captured = await this.waitForViewport(guest, (viewport) => coversCaptureTarget(viewport, target))
        ?? before.viewport;
      const image = await withCommandTimeout(this.capturePageWithRetry(guest), this.cdpCommandTimeoutMs, "capturePage");
      if (isEmptyCapture(image)) return emptyCaptureError();
      const encoded = encodeScreenshot(image);
      // 与「撑到位」同一个判据：差一条滚动条的宽度不算没截全
      const truncated = !coversCaptureTarget(captured, page);
      return ok({
        dataUrl: encoded.dataUrl,
        kind: "fullPage",
        width: encoded.width,
        height: encoded.height,
        scale: roundScale(encoded.width / captured.width),
        ...(truncated ? { truncated: true } : {}),
        pageWidth: page.width,
        pageHeight: page.height,
      });
    } finally {
      await this.restoreCaptureSurface(guest, before.viewport, scroll);
    }
  }

  /** 复原撑大：推 size: null，等视口回到截图前的尺寸再恢复滚动位置（先恢复滚动会被大视口夹回 0）。失败一律吞掉。 */
  private async restoreCaptureSurface(
    guest: WebContents,
    viewport: { width: number; height: number },
    scroll: { x: number; y: number } | null,
  ): Promise<void> {
    this.sendCaptureSurface(guest, null);
    if (guest.isDestroyed()) return;
    try {
      // 与撑大时同一个判据：复原后多出一条滚动条（宽度少一条）也算缩回去了
      await this.waitForViewport(guest, (current) => backToViewport(current, viewport));
      if (scroll) await this.evaluate(guest, `window.scrollTo(${scroll.x}, ${scroll.y})`);
    } catch {
      // 复原是尽力而为：页面卡死或已销毁时恢复不了滚动，不能把截图本身的结果盖掉
    }
  }

  /**
   * 宿主窗口能容纳的 CSS 尺寸：渲染进程撑大 webview 时与窗口取小（browserEntryPlacement），这里取同一个口径——
   * 宿主页面的 innerWidth / innerHeight（宿主的 CSS 像素；webview 跟随宿主缩放，与 guest 的 CSS 像素一致）。
   * 取不到（宿主已销毁、求值失败或超时）返回 null，到位判据退回整页尺寸。
   */
  private async hostWindowSize(guest: WebContents): Promise<CssSize | null> {
    const host = guest.hostWebContents;
    if (!host || host.isDestroyed()) return null;
    try {
      const value = await withCommandTimeout(
        host.executeJavaScript("({ width: window.innerWidth, height: window.innerHeight })") as Promise<unknown>,
        this.cdpCommandTimeoutMs,
        "hostWindowSize",
      );
      const record = isBrowserRecord(value) ? value : {};
      const { width, height } = record;
      return typeof width === "number" && width > 0 && typeof height === "number" && height > 0 ? { width, height } : null;
    } catch {
      return null;
    }
  }

  /**
   * 每 16 毫秒读一次布局指标，直到 reached 成立或满 1 秒；返回最后一次读到的 CSS 视口（读不到返回 null）。
   * 读布局失败就不再等，交给调用方照截（参考 Codex 的做法）。
   */
  private async waitForViewport(
    guest: WebContents,
    reached: (viewport: { width: number; height: number }) => boolean,
  ): Promise<{ width: number; height: number } | null> {
    return await pollViewport(
      async () => layoutMetrics(await this.cdp(guest, "Page.getLayoutMetrics")).viewport,
      reached,
    );
  }

  /**
   * armed 命令执行之前，等 guest 视口真正变到渲染进程报来的落点尺寸。
   *
   * 渲染进程挪完落点只等了 nextTick 就发命令，webview 的新尺寸要过一阵才同步到 guest：不等的话，
   * 右栏收起后 parked 宽度为 0 的标签会截出 0×0 的空图；坐标动作读到的还是 parked 的旧视口，与 armed 尺寸截的参照对不上，
   * 一直报 screenshot_required。口径与坐标参照一致（innerWidth / innerHeight），容差与坐标换算共用一个常量。
   * 满 1 秒仍不到位就照常往下走：截图出空图按失败交回，坐标动作和参照比、不一致报 screenshot_required。
   * 可见标签不带 armed，不白等。
   */
  private async settleArmedViewport(guest: WebContents, params: BrowserAgentTarget): Promise<void> {
    const armed = params.armed;
    if (!armed) return;
    await pollViewport(() => this.cssViewport(guest), (viewport) => sameViewportSize(viewport, armed));
  }

  /** 页面当前的滚动位置（整页截图前记下，截完恢复）；取不到返回 null，截完不恢复。 */
  private async scrollPosition(guest: WebContents): Promise<{ x: number; y: number } | null> {
    try {
      const value = await this.evaluate(guest, "({ x: window.scrollX, y: window.scrollY })");
      const record = isBrowserRecord(value) ? value : {};
      return typeof record.x === "number" && typeof record.y === "number" ? { x: record.x, y: record.y } : null;
    } catch (error) {
      rethrowIfFatal(error);
      return null;
    }
  }

  /** 经宿主把撑大 / 复原请求推给渲染进程；宿主已销毁时跳过（没有可撑大的 webview）。 */
  private sendCaptureSurface(guest: WebContents, size: { width: number; height: number } | null): void {
    const host = guest.hostWebContents;
    if (!host || host.isDestroyed()) return;
    const payload: BrowserGuestEvent = { type: "agent-capture-surface", guestWebContentsId: guest.id, size };
    emit(host, browserGuestIpc.guestEvent, payload);
  }

  // —— 写 ——

  async click(params: BrowserAgentClickAction): Promise<Result<BrowserAgentActionResult>> {
    // 编号与坐标二选一；坐标点击不滚动、不做遮挡检查
    const resolved = await this.resolvePointer(params);
    if (!resolved.ok) return resolved.error;
    const { guest, point } = resolved;

    return await this.withFocusEmulation(guest, async () => {
      try {
        await this.movePointer(guest, point);
        // 移动光标后停留 300ms，让用户看清要点哪里
        await new Promise((resolve) => setTimeout(resolve, 300));
        // 双击不是发两次单击：Chromium 靠 clickCount 递增识别连击，第二下要带 clickCount: 2。
        // 缺省按左键单击（IPC 解析已经补齐；这里再兜一次，控制器被直接调用时行为一致）
        const clickCount = params.clickCount ?? 1;
        const button = params.button ?? "left";
        for (let count = 1; count <= clickCount; count += 1) {
          const base = { x: point.x, y: point.y, button, clickCount: count };
          await this.cdp(guest, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            ...base,
          });
          await this.cdp(guest, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            ...base,
          });
        }
        this.sendPointer(guest, point, "click");
        return ok(this.actionResult(guest));
      } catch (error) {
        return this.interrupted(error) ?? this.failure(guest, "browser_agent_command_failed", error);
      }
    });
  }

  async hover(params: BrowserAgentHoverAction): Promise<Result<BrowserAgentActionResult>> {
    const resolved = await this.resolvePointer(params);
    if (!resolved.ok) return resolved.error;

    return await this.withFocusEmulation(resolved.guest, async () => {
      try {
        await this.movePointer(resolved.guest, resolved.point);
        await this.cdp(resolved.guest, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: resolved.point.x,
          y: resolved.point.y,
        });
        return ok(this.actionResult(resolved.guest));
      } catch (error) {
        return this.interrupted(error) ?? this.failure(resolved.guest, "browser_agent_command_failed", error);
      }
    });
  }

  /**
   * 填充输入框：三击 + 全选 + insertText。
   *
   * 三击一步做两件事——建立文档焦点、选中输入框全部内容，而这正是真人清空重填的动作。
   * 不能用 `DOM.focus`：它只改 activeElement，`document.hasFocus()` 仍是 false，
   * 而 `Input.insertText` 依赖文档焦点，实测在那种状态下一个字符都插不进去。
   *
   * 三击在 contenteditable 富文本里只选中一个段落，所以再补一次 `selectAll` 编辑命令：
   * 它随 keyDown 直接下发给渲染进程的编辑器，不经宿主菜单层，macOS 上也生效。
   * 对普通输入框这一步是幂等的。
   */
  async fill(params: BrowserAgentFillAction): Promise<Result<BrowserAgentActionResult>> {
    const resolved = await this.resolvePoint(params);
    if (!resolved.ok) return resolved.error;
    const { guest, point } = resolved;

    return await this.withFocusEmulation(guest, async () => {
      try {
        await this.movePointer(guest, point);
        // 移动光标后停留 300ms，让用户看清要填写哪个输入框
        await new Promise((resolve) => setTimeout(resolve, 300));
        await this.click3(guest, point);
        this.sendPointer(guest, point, "click");
        await this.selectAll(guest);
        if (params.text) {
          // 有选中内容时 insertText 是替换，正是要的语义
          await this.cdp(guest, "Input.insertText", { text: params.text });
        } else {
          // 空串表示清空。insertText("") 是否会删掉选区未验证，用退格更确定
          for (const type of ["keyDown", "keyUp"] as const) {
            await this.cdp(guest, "Input.dispatchKeyEvent", {
              type,
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
              nativeVirtualKeyCode: 8,
            });
          }
        }
        return ok(this.actionResult(guest));
      } catch (error) {
        return this.interrupted(error) ?? this.failure(guest, "browser_agent_command_failed", error);
      }
    });
  }

  /**
   * 逐字输入：先单击建立焦点并把光标落到点击处，再按字符派发按键事件。
   *
   * 与 fill 的区别在于每个字符都走 keydown → keypress → input 完整事件链，
   * 联想下拉、@ 提及、快捷输入这类监听按键的组件才会响应；`insertText` 只触发 input。
   */
  async type(params: BrowserAgentTypeAction): Promise<Result<BrowserAgentActionResult>> {
    // 不带编号时输入到页面当前获得焦点的元素，不点击、不查元素（比如先按坐标点进跨站内嵌页的输入框）
    if (params.ref === undefined) {
      const session = this.openSession(params);
      if (!session.ok) return session.error;
      return await this.withFocusEmulation(session.guest, async () => {
        try {
          await this.typeCharacters(session.guest, params.text);
          return ok(this.actionResult(session.guest));
        } catch (error) {
          return this.interrupted(error) ?? this.failure(session.guest, "browser_agent_command_failed", error);
        }
      });
    }
    const resolved = await this.resolvePoint({ ...params, ref: params.ref });
    if (!resolved.ok) return resolved.error;
    const { guest, point } = resolved;

    return await this.withFocusEmulation(guest, async () => {
      try {
        const base = { x: point.x, y: point.y, button: "left" as const, clickCount: 1 };
        await this.movePointer(guest, point);
        // 移动光标后停留 300ms，让用户看清要输入的位置
        await new Promise((resolve) => setTimeout(resolve, 300));
        await this.cdp(guest, "Input.dispatchMouseEvent", { type: "mousePressed", ...base });
        await this.cdp(guest, "Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
        this.sendPointer(guest, point, "click");
        // 光标移到末尾：单击落在文本中间时，接着输入会插在中间
        guest.sendInputEvent({ type: "keyDown", keyCode: "End" });
        guest.sendInputEvent({ type: "keyUp", keyCode: "End" });
        await this.typeCharacters(guest, params.text);
        return ok(this.actionResult(guest));
      } catch (error) {
        return this.interrupted(error) ?? this.failure(guest, "browser_agent_command_failed", error);
      }
    });
  }

  /** 逐个字符派发按键：换行按 Enter，其余带 text 的 keyDown 由 Chromium 自动补出 keypress 与 input。 */
  private async typeCharacters(guest: WebContents, text: string): Promise<void> {
    for (const char of text) {
      if (char === "\n") {
        guest.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        guest.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        continue;
      }
      await this.cdp(guest, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: char,
        text: char,
        unmodifiedText: char,
      });
      await this.cdp(guest, "Input.dispatchKeyEvent", { type: "keyUp", key: char });
    }
  }

  async select(
    params: BrowserAgentSelectAction,
  ): Promise<Result<{ selected: string; dialog?: BrowserAgentDialogInfo }>> {
    const session = this.openSession(params);
    if (!session.ok) return session.error;
    const entry = this.resolveEntry(session.state, params);
    if (!entry.ok) return entry.error;
    const { guest } = session;

    try {
      const outcome = await selectOption(this.cdpContext(guest), entry.entry.backendDOMNodeId, params.value);
      if (outcome.kind === "stale") return agentError("browser_agent_node_stale");
      if (outcome.kind === "empty") return this.commandFailed("browser_agent_command_failed", "empty result");
      if (outcome.kind === "not-select") return agentError("browser_agent_not_select");
      if (outcome.kind === "not-found") {
        return agentError("browser_agent_option_not_found", {
          details: { options: outcome.options },
        });
      }
      return ok({ selected: outcome.selected, ...this.actionResult(guest) });
    } catch (error) {
      // 下拉选择要先读到选中项才算成功：中途弹出弹窗时没有选中项可报，按弹窗挡住处理
      return this.failure(guest, "browser_agent_command_failed", error);
    }
  }

  async upload(params: BrowserAgentUploadAction): Promise<Result<BrowserAgentActionResult>> {
    const session = this.openSession(params);
    if (!session.ok) return session.error;
    const entry = this.resolveEntry(session.state, params);
    if (!entry.ok) return entry.error;

    // 主进程侧检查存在性：CDP 对不存在的路径不报错，表单会静默拿到一个空文件
    const missing = params.paths.find((path) => !existsSync(path));
    if (missing !== undefined) {
      return agentError("browser_agent_file_not_found", { details: { path: missing } });
    }

    try {
      await this.cdp(session.guest, "DOM.setFileInputFiles", {
        files: params.paths,
        backendNodeId: entry.entry.backendDOMNodeId,
      });
      return ok(this.actionResult(session.guest));
    } catch (error) {
      // 目标不是 <input type="file"> 时 CDP 直接报错，与其它命令失败一起归到 command_failed
      return this.interrupted(error) ?? this.failure(session.guest, "browser_agent_command_failed", error);
    }
  }

  /**
   * 按键作用于页面当前焦点，不带坐标——实测焦点在输入框时发 Enter 不会触发别处的按钮。
   * 因此这个工具通常要跟在一次 click 或 fill 之后，工具描述里已写明。
   */
  async press(params: BrowserAgentPressAction): Promise<Result<BrowserAgentActionResult>> {
    const resolved = this.resolveActionGuest(params);
    if (!resolved.ok) return resolved.error;
    const { guest } = resolved;

    try {
      const keyCode = ELECTRON_KEY_CODES[params.key];
      guest.sendInputEvent({ type: "keyDown", keyCode, modifiers: params.modifiers });
      guest.sendInputEvent({ type: "keyUp", keyCode, modifiers: params.modifiers });
      return ok(this.actionResult(guest));
    } catch (error) {
      return this.commandFailed("browser_agent_command_failed", error);
    }
  }

  async scroll(params: BrowserAgentScrollAction): Promise<Result<BrowserAgentActionResult>> {
    // 给了落点就按参照截图换算（要有参照、视口没变、不越界）；没给落在视口中心，不需要截过图
    const landing = params.x !== undefined && params.y !== undefined
      ? await this.resolveCoordinate(params, { x: params.x, y: params.y })
      : null;
    if (landing && !landing.ok) return landing.error;
    const session = landing ?? this.openSession(params);
    if (!session.ok) return session.error;
    const { guest } = session;

    try {
      // 滚轮事件作用于指针所在的元素。固定用 (0,0) 会滚到左上角那个元素上——
      // 页面左上角常常是侧边栏或固定头部，滚的就不是主内容了。不给落点时取视口中心。
      const point = landing?.ok ? landing.point : await viewportCenter(this.cdpContext(guest));
      // 滚动只让光标就位，不等它飞到：滚轮没有「按下」那一拍可看
      this.sendPointer(guest, point, "move");
      await this.cdp(guest, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: point.x,
        y: point.y,
        // 缺的方向按 0（IPC 解析已经补齐；这里再兜一次）
        deltaX: params.deltaX ?? 0,
        deltaY: params.deltaY ?? 0,
      });
      return ok(this.actionResult(guest));
    } catch (error) {
      return this.interrupted(error) ?? this.failure(guest, "browser_agent_command_failed", error);
    }
  }

  /**
   * 拖拽：移到起点 → 按下 → 分步移动（按住左键）→ 松开。
   * 画布绘制、拖滑块和网页原生拖放都只靠这一套鼠标事件完成。起点、终点分别校验，任何一个不合格都一个事件不发。
   * 拖动途中光标跟着走，但每一步不等光标动画走完（只在移到起点时停一拍）。
   */
  async drag(params: BrowserAgentDragAction): Promise<Result<BrowserAgentActionResult>> {
    const session = this.openSession(params);
    if (!session.ok) return session.error;
    const { guest, state } = session;
    const viewport = await this.readViewport(guest, params);
    if (!viewport.ok) return viewport.error;
    const from = this.convertPoint(state, { x: params.fromX, y: params.fromY }, viewport.size);
    if (!from.ok) return from.error;
    const to = this.convertPoint(state, { x: params.toX, y: params.toY }, viewport.size);
    if (!to.ok) return to.error;
    const start = from.point;
    const end = to.point;
    // 左键按着时鼠标所在的点；正常松开后置 null。按下之后任何一步出错，finally 按它补发一次松开
    let held: { x: number; y: number } | null = null;

    return await this.withFocusEmulation(guest, async () => {
      try {
        await this.movePointer(guest, start);
        await this.cdp(guest, "Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
        // 发按下之前就记上：按下这条命令本身超时，页面也可能已经收到了
        held = start;
        await this.cdp(guest, "Input.dispatchMouseEvent", {
          type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1,
        });
        for (let step = 1; step <= DRAG_STEPS; step += 1) {
          const point = {
            x: start.x + (end.x - start.x) * step / DRAG_STEPS,
            y: start.y + (end.y - start.y) * step / DRAG_STEPS,
          };
          await delay(DRAG_STEP_INTERVAL_MS);
          this.sendPointer(guest, point, "move");
          held = point;
          await this.cdp(guest, "Input.dispatchMouseEvent", {
            type: "mouseMoved", x: point.x, y: point.y, button: "left", buttons: 1,
          });
        }
        await this.cdp(guest, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1,
        });
        held = null;
        return ok(this.actionResult(guest));
      } catch (error) {
        return this.interrupted(error) ?? this.failure(guest, "browser_agent_command_failed", error);
      } finally {
        if (held) this.releaseAfterFailure(guest, held);
      }
    });
  }

  /**
   * 拖拽按下之后出错（命令失败、超时、弹窗打断），尽力补发一次松开——
   * 否则页面一直以为左键按着，用户之后在页面上一动鼠标就成了拖拽。
   * 超时后调试连接已被断开，先重新附加；不经弹窗检查直接发、不等结果，补发失败就算了，原来的错误照常交回。
   */
  private releaseAfterFailure(guest: WebContents, point: { x: number; y: number }): void {
    try {
      if (guest.isDestroyed() || this.ensureAttached(guest)) return;
      this.sendWithoutWaiting(guest, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1,
      });
    } catch {
      // 见方法注释：尽力而为
    }
  }

  /**
   * 前进 / 后退会去到的那条历史记录（不导航），供渲染进程按目标站点要权限。
   * 只读导航历史，不附加调试连接，也不看弹窗：查一下不会改动页面。
   */
  async historyPeek(
    params: BrowserAgentTarget & { direction: "back" | "forward" },
  ): Promise<Result<{ url: string; title: string }>> {
    const resolved = this.resolveGuest(params);
    if (!resolved.ok) return resolved.error;
    const entry = historyEntry(resolved.guest, params.direction);
    return entry ? ok({ url: entry.url, title: entry.title }) : agentError("browser_agent_no_history");
  }

  async navigate(
    params: BrowserAgentNavigateAction,
  ): Promise<Result<BrowserAgentNavigationResult>> {
    // expectedOrigin 对刷新是「当前页面的站点」，对前进后退是「要去的那条记录的站点」，
    // 打开网址不带（审批的是目标网址本身）。所以只有刷新交给通用的页面站点核对，前进后退在下面单独比
    const { expectedOrigin, ...target } = params;
    // 打开网址要经调试命令发出，得先建会话；前进、后退、刷新是 WebContents 自带能力，不必附加
    const session = params.action === "open"
      ? this.openSession(target)
      : this.resolveActionGuest(params.action === "reload" ? params : target);
    if (!session.ok) return session.error;
    const { guest } = session;
    if ((params.action === "back" || params.action === "forward") && expectedOrigin !== undefined) {
      // 审批的是查到的那条记录；审批期间历史变了（要去的已不是那个站点）就不跳，与 Chrome 的 entryId 同一用意
      const entry = historyEntry(guest, params.action);
      if (entry && !siteMatches(siteOriginOf(entry.url), expectedOrigin)) {
        return agentError("browser_agent_page_navigated");
      }
    }

    // Agent 主动导航不带用户手势：重启后恢复的标签不先解除拦截，它要的下载会被静默挡掉，而这里照样报成功
    this.guests.liftRestoredDownloadBlock(guest.id);

    // 状态码只在 did-navigate 上有，得在发起导航前挂好监听
    let httpStatus: number | undefined;
    const onNavigate = (_event: unknown, _url: string, code: number) => {
      httpStatus = code;
    };
    guest.on("did-navigate", onNavigate);

    try {
      await this.disableFocusEmulationBeforeNavigation(guest);
      if (params.action === "open") {
        // 用 Page.navigate 而不是 loadURL：它与其它命令共用同一套时限；且由浏览器进程处理，
        // 实测页面卡死时也会立刻返回，不会被卡死的旧页面拖住
        const response = await this.cdp(guest, "Page.navigate", { url: params.url });
        const errorText = (response as { errorText?: unknown })?.errorText;
        // ERR_ABORTED 不是失败：页面在加载中途自己跳转（登录重定向、SPA 路由）或触发下载时
        // 都会报它，此时导航仍在进行或已转成下载，等它停下来再汇报停在了哪
        if (typeof errorText === "string" && errorText && !errorText.endsWith("ERR_ABORTED")) {
          return this.commandFailed("browser_agent_navigation_failed", errorText);
        }
      } else if (params.action === "back") {
        // 没有历史单独报码：与「网址打不开」区分开，模型才知道该改用网址直接打开，而不是检查网址
        if (!guest.navigationHistory.canGoBack()) {
          return agentError("browser_agent_no_history");
        }
        guest.navigationHistory.goBack();
      } else if (params.action === "forward") {
        if (!guest.navigationHistory.canGoForward()) {
          return agentError("browser_agent_no_history");
        }
        guest.navigationHistory.goForward();
      } else {
        // 只做普通刷新。页面进程已停止或上次命令超时的情况由渲染进程改走重建，到不了这里
        guest.reload();
      }
      // 导航后旧 ref 整批作废。四种导航共用这一处，不散到各分支
      this.invalidate(params.tabId);
      // 前进、后退、刷新都是异步的，Page.navigate 返回时页面也还在加载；统一等它停下来
      await this.waitUntilIdle(guest);
      if (guest.isDestroyed()) return agentError("browser_agent_guest_unavailable");
      return ok({
        url: guest.getURL(),
        title: guest.getTitle(),
        ...(httpStatus !== undefined && httpStatus > 0 ? { httpStatus } : {}),
        // 新页面加载时弹出的弹窗（比如进站 alert）随结果交回，模型才知道下一步要先处理它
        ...this.actionResult(guest),
      });
    } catch (error) {
      // 导航途中页面弹出弹窗（与 Chrome 动作层一致）：导航命令已经发出，如实报停在哪并带上弹窗
      if (error instanceof DialogInterruption) {
        return ok({ url: guest.getURL(), title: guest.getTitle(), dialog: { ...error.dialog } });
      }
      return this.failure(guest, "browser_agent_navigation_failed", error);
    } finally {
      if (!guest.isDestroyed()) guest.removeListener("did-navigate", onNavigate);
    }
  }

  async waitFor(params: BrowserAgentWaitAction): Promise<Result<null>> {
    // 等文字要在页面里执行脚本，得先建会话；等加载只看 WebContents 状态，不必附加
    const session = params.until === "text" ? this.openSession(params) : this.resolveActionGuest(params);
    if (!session.ok) return session.error;
    const { guest } = session;

    const deadline = Date.now() + BROWSER_AGENT_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (guest.isDestroyed()) return agentError("browser_agent_guest_unavailable");
      // 等待期间页面弹出了弹窗：页面被阻塞，再等下去条件也不会满足，先报给模型、由它请用户点掉
      const blocked = this.dialogPending(guest);
      if (blocked) return blocked;
      try {
        if (params.until === "load") {
          if (!guest.isLoading()) return ok(null);
        } else {
          const found = await this.evaluate(guest, textPresentExpression(params.text));
          if (found === true) return ok(null);
        }
      } catch (error) {
        // 超时说明页面卡死，不是「还没出现」：继续轮询只会每轮再等满一个时限；弹窗挡住了也一样等不到
        if (error instanceof BrowserCommandTimeoutError || error instanceof DialogInterruption) {
          return this.failure(guest, "browser_agent_command_failed", error);
        }
        // 导航中途执行脚本会失败，属于等待期间的正常状态，继续轮询
      }
      await delay(WAIT_POLL_INTERVAL_MS);
    }
    return agentError("browser_agent_wait_timeout");
  }

  /**
   * 作废该标签的全部 ref。
   *
   * 两处触发：Agent 自己的导航（同步调用，保证返回前已作废），以及 Guest 的
   * `did-navigate`（用户点链接、页面自行跳转、Agent 点了一个会导航的按钮）。
   */
  invalidate(tabId: string): void {
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.generation += 1;
    state.table = state.table ? invalidateRefTable(state.table) : null;
  }

  dispose(tabId: string): void {
    this.tabs.delete(tabId);
  }

  /**
   * 轮次结束时断开调试连接（参考 Codex 的做法）。
   *
   * 挂着调试连接时 Chromium 不做无响应检测（实测）：不断开的话，Agent 用过的标签卡死后，
   * 用户点击、刷新都等不到错误页。元素引用与导航监听都保留，下一轮第一条命令由
   * openSession 自动重连，实测断开重连后 backendNodeId 仍然有效。
   *
   * 页面上还挂着网页弹窗时也不替用户关：内置弹窗是 FtAi 窗口上的原生框，
   * 经调试协议处理后原生框不会消失、反而锁住整个窗口，只能留给用户自己点。断开时清掉弹窗状态
   * （断开后收不到关闭事件），所以始终同步返回，调用方与现有测试都依赖这一点。
   */
  detach(params: BrowserAgentTarget): Result<null> {
    const resolved = this.resolveGuest(params);
    if (!resolved.ok) return resolved.error;
    try {
      this.detachDebugger(resolved.guest);
      return ok(null);
    } catch (error) {
      return this.commandFailed("browser_agent_debugger_failed", error);
    }
  }

  // —— 内部 ——

  /** 断开调试连接。断开后收不到弹窗事件，记着的弹窗状态随之清空，下一轮重新挂上后不残留。 */
  private detachDebugger(guest: WebContents): void {
    const state = this.dialogStates.get(guest);
    if (state) state.open = null;
    this.focusEmulated.delete(guest);
    if (guest.debugger.isAttached()) guest.debugger.detach();
  }

  /** 只解析 Guest、不附加调试连接：给不发调试命令的路径用。 */
  private resolveGuest(
    params: BrowserAgentTarget,
  ): { ok: true; guest: WebContents } | { ok: false; error: Result<never> } {
    const guest = this.guests.resolveManagedGuest(params.webContentsId);
    if (!guest) {
      return { ok: false, error: agentError("browser_agent_guest_unavailable") };
    }
    return { ok: true, guest };
  }

  /** 不发调试命令、但会改动页面的路径（按键、前进后退刷新、等加载）：弹窗挂着时同样先挡住。 */
  private resolveActionGuest(
    params: BrowserAgentTarget,
  ): { ok: true; guest: WebContents } | { ok: false; error: Result<never> } {
    const resolved = this.resolveGuest(params);
    if (!resolved.ok) return resolved;
    const moved = pageNavigatedAway(resolved.guest, params.expectedOrigin);
    if (moved) return { ok: false, error: moved };
    const blocked = this.dialogPending(resolved.guest);
    return blocked ? { ok: false, error: blocked } : resolved;
  }

  private openSession(
    params: BrowserAgentTarget,
  ):
    | { ok: true; guest: WebContents; state: AgentTabState }
    | { ok: false; error: Result<never> } {
    const resolved = this.resolveGuest(params);
    if (!resolved.ok) return resolved;
    const { guest } = resolved;
    // 页面已不在审批时的站点就什么都不做，连调试连接都不挂（不读、不发输入）
    const moved = pageNavigatedAway(guest, params.expectedOrigin);
    if (moved) return { ok: false, error: moved };
    // 先挂监听再附加：附加后马上开 Page 域，这之后的弹窗事件一个都不能漏
    this.observe(guest, params.tabId);
    // 弹窗挂着时页面被阻塞，发出去的命令只会卡住：直接报弹窗待处理，带上类型与文字
    const blocked = this.dialogPending(guest);
    if (blocked) return { ok: false, error: blocked };
    // 超时后连接会被断开，这里是重新附加的唯一入口：页面仍卡死时附加照样成功，命令再超时一次
    const attachError = this.ensureAttached(guest);
    if (attachError) return { ok: false, error: attachError };

    let state = this.tabs.get(params.tabId);
    if (!state || state.guestId !== guest.id) {
      // guestId 变了说明标签被重建过，旧 ref 指向的是上一个 Guest 的节点，不能沿用；
      // 坐标参照同理：那张截图截的是上一个页面进程，新页面必须重新截
      state = { guestId: guest.id, table: null, generation: (state?.generation ?? 0) + 1, reference: null };
      this.tabs.set(params.tabId, state);
    }
    return { ok: true, guest, state };
  }

  /** 编号与坐标二选一的落点。编号走原来的「滚进视口 + 遮挡检测」，坐标按参照截图换算，不做遮挡检查。 */
  private async resolvePointer(
    params: BrowserAgentTarget & BrowserAgentPointer,
  ): Promise<{ ok: true; guest: WebContents; point: { x: number; y: number } } | { ok: false; error: Result<never> }> {
    if ("ref" in params) return this.resolvePoint(params);
    return this.resolveCoordinate(params, { x: params.x, y: params.y });
  }

  /**
   * 坐标（参照截图上的像素）→ CSS 像素：先建会话（核对站点、挂调试连接），再读当前 CSS 视口，最后交给共用的纯函数。
   * 视口要在执行时现读：截图之后用户可能拖窄了右栏，旧图上的位置已经对不上页面，此时报 screenshot_required。
   */
  private async resolveCoordinate(params: BrowserAgentTarget, point: { x: number; y: number }): Promise<PointResolution> {
    const session = this.openSession(params);
    if (!session.ok) return session;
    const viewport = await this.readViewport(session.guest, params);
    if (!viewport.ok) return viewport;
    const converted = this.convertPoint(session.state, point, viewport.size);
    if (!converted.ok) return converted;
    return { ok: true, guest: session.guest, state: session.state, point: converted.point };
  }

  private convertPoint(
    state: AgentTabState,
    point: { x: number; y: number },
    viewport: CssSize | null,
  ): { ok: true; point: { x: number; y: number } } | { ok: false; error: Result<never> } {
    // 读不到当前视口就无从判断参照还准不准，按「需要重新截图」处理
    if (!viewport) return { ok: false, error: agentError("browser_agent_screenshot_required") };
    const converted = toCssPoint(state.reference, point, viewport);
    return converted.ok
      ? { ok: true, point: { x: converted.x, y: converted.y } }
      : { ok: false, error: coordinateError(converted.code) };
  }

  /**
   * 读 CSS 视口；超时与弹窗打断按命令失败交回，其余读不到返回 size: null。
   * 标签为这条命令挪进了 armed 落点时，先等 guest 视口变到落点尺寸再读。
   */
  private async readViewport(
    guest: WebContents,
    params: BrowserAgentTarget,
  ): Promise<{ ok: true; size: CssSize | null } | { ok: false; error: Result<never> }> {
    try {
      await this.settleArmedViewport(guest, params);
      return { ok: true, size: await this.cssViewport(guest) };
    } catch (error) {
      return { ok: false, error: await this.failure(guest, "browser_agent_command_failed", error) };
    }
  }

  private resolveEntry(
    state: AgentTabState,
    params: BrowserAgentRefAction,
  ): { ok: true; entry: BrowserRefEntry } | { ok: false; error: Result<never> } {
    const found = lookupRef(state.table, params.tabId, params.ref);
    if (found.ok) return { ok: true, entry: found.entry };
    const code: AgentError = found.code === "no-snapshot"
      ? "browser_agent_no_snapshot"
      : found.code === "wrong-tab"
        ? "browser_agent_ref_wrong_tab"
        : "browser_agent_ref_unknown";
    return { ok: false, error: agentError(code) };
  }

  /**
   * 取目标的点击坐标：先滚进视口，再取坐标，最后做遮挡检测。
   *
   * 顺序不能换。`DOM.getBoxModel` 与 `Input.dispatchMouseEvent` 用的都是视口坐标，
   * 元素在视口外时坐标会落到视口之外，事件点不到任何东西；而滚动会触发懒加载与
   * 重排，滚完必须重新取坐标，用滚动前的值就是在赌页面没变。
   *
   * 同进程 iframe 里的节点不需要特殊处理：CDP 给的坐标已经换算到顶层视口。
   * 跨域 iframe 是独立渲染进程与独立 CDP target，snapshot 阶段就取不到它的节点。
   */
  private async resolvePoint(
    params: BrowserAgentRefAction,
  ):
    | Promise<
      | { ok: true; guest: WebContents; point: { x: number; y: number } }
      | { ok: false; error: Result<never> }
    > {
    const session = this.openSession(params);
    if (!session.ok) return session;
    const entry = this.resolveEntry(session.state, params);
    if (!entry.ok) return entry;
    const { guest } = session;
    const backendNodeId = entry.entry.backendDOMNodeId;

    try {
      const located = await locateTarget(this.cdpContext(guest), backendNodeId, async () => {
        // 滚动后停留 300ms，让用户看清元素位置
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      if (located.kind === "stale") return { ok: false, error: agentError("browser_agent_node_stale") };
      if (located.kind === "occluded") {
        return {
          ok: false,
          error: agentError("browser_agent_element_occluded", {
            details: { blockedBy: located.blockedBy },
          }),
        };
      }
      return { ok: true, guest, point: located.point };
    } catch (error) {
      // 走到这里的只有超时与弹窗打断：locateTarget 吞掉的是普通失败，这两种一律往外抛（见 cdpContext 的 isFatal）
      return { ok: false, error: await this.failure(guest, "browser_agent_command_failed", error) };
    }
  }

  /** 每个 Guest 只挂一次的监听：导航作废 ref、销毁时清状态、网页弹窗事件。 */
  private observe(guest: WebContents, tabId: string): void {
    if (this.observedGuests.has(guest)) return;
    this.observedGuests.add(guest);
    // Guest 销毁后 tabs 里的状态就没有对应对象了，留着只会让下次 attach 判断失真
    guest.once("destroyed", () => this.dispose(tabId));
    // 主文档换了，旧 ref 指向的 backendNodeId 全部悬空；同文档内的 hash 路由不触发这个事件，
    // 那种情况节点还在，ref 继续有效
    guest.on("did-navigate", () => this.invalidate(tabId));
    // 网页弹窗事件经调试连接的 message 事件到达（要先开 Page 域）。监听挂在 debugger 对象上，
    // 断开重连不用重挂；只在第一次见到这个 Guest 时挂，免得重连几次就收到几份事件
    guest.debugger.on("message", (_event: unknown, method: unknown, params: unknown) => {
      this.onDebuggerMessage(guest, method, params);
    });
  }

  /**
   * 附加调试连接（已附加就什么都不做）。
   *
   * 每次真正附加后发 Page.enable，只发不等、失败忽略：等它会让每次重新挂上都多一次往返，
   * 页面卡死时还会先卡在这里；它在 attach 之后同步发出，所以一定排在这次挂载的第一条命令之前。
   * - Page.enable：网页弹窗事件要靠它才收得到。
   * - 焦点模拟不在 attach 时常驻开启，而是仅包裹单个交互输入动作（见 `withFocusEmulation`）：
   *   Chromium 152 在后台标签页保持 `emulate_focus_ = true` 且发生同进程 `LocalFrame::SwapIn` 导航
   *   （尤其是 `about:blank` 首次跳转）时，会在 `InspectorEmulationAgent::disable` ->
   *   `FrameSelection::FocusedOrActiveStateChanged` 解引用已 Detach 帧的空 Document 导致渲染进程崩溃。
   */
  private ensureAttached(guest: WebContents): Result<never> | null {
    if (guest.debugger.isAttached()) return null;
    try {
      guest.debugger.attach("1.3");
    } catch (error) {
      return this.commandFailed("browser_agent_debugger_failed", error);
    }
    this.focusEmulated.delete(guest);
    this.sendWithoutWaiting(guest, "Page.enable");
    return null;
  }

  /**
   * 在单个交互输入动作期间开启后台焦点模拟，动作结束后立即关闭，
   * 避免后续导航在 `emulate_focus_ = true` 状态下触发 Blink 渲染进程空指针崩溃。
   */
  private async withFocusEmulation<T>(guest: WebContents, action: () => Promise<T>): Promise<T> {
    this.enableFocusEmulation(guest);
    try {
      return await action();
    } finally {
      this.disableFocusEmulationWithoutWaiting(guest);
    }
  }

  private enableFocusEmulation(guest: WebContents): void {
    if (guest.isDestroyed() || !guest.debugger.isAttached()) return;
    this.focusEmulated.add(guest);
    this.sendWithoutWaiting(guest, "Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  private disableFocusEmulationWithoutWaiting(guest: WebContents): void {
    if (!this.focusEmulated.has(guest)) return;
    this.focusEmulated.delete(guest);
    if (guest.isDestroyed() || !guest.debugger.isAttached()) return;
    this.sendWithoutWaiting(guest, "Emulation.setFocusEmulationEnabled", { enabled: false });
  }

  private async disableFocusEmulationBeforeNavigation(guest: WebContents): Promise<void> {
    if (!this.focusEmulated.has(guest)) return;
    this.focusEmulated.delete(guest);
    if (guest.isDestroyed() || !guest.debugger.isAttached()) return;
    try {
      await withCommandTimeout(
        guest.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }),
        this.cdpCommandTimeoutMs,
        "Emulation.setFocusEmulationEnabled",
      );
    } catch {
      // 尽力而为：不支持或页面已断连时不阻断导航
    }
  }

  private sendWithoutWaiting(guest: WebContents, method: string, params?: Record<string, unknown>): void {
    try {
      void guest.debugger.sendCommand(method, params).catch(() => {});
    } catch {
      // 见 ensureAttached：这条命令失败不影响后续动作
    }
  }

  private dialogStateOf(guest: WebContents): GuestDialogState {
    let state = this.dialogStates.get(guest);
    if (!state) {
      state = { open: null, waiters: new Set() };
      this.dialogStates.set(guest, state);
    }
    return state;
  }

  /**
   * 调试连接上的事件，只关心网页弹窗的弹出与关闭。
   *
   * 内置只「知道」弹窗、不代点：alert / confirm / prompt 在 FtAi 整个窗口上弹 Electron 的原生框，
   * 经 Page.handleJavaScriptDialog 处理后网页那一层继续执行了，原生框却不会消失，整个窗口被锁住，
   * Electron 也没有公开接口能关掉它（实测）。所以这里只记下弹窗，让动作结果带上它、让后续动作报
   * dialog_pending，由模型请用户在 FtAi 窗口里点掉。
   *
   * - 「离开此网站？」（beforeunload）维持现状：由 browser-guest-manager 的 will-prevent-unload 弹原生框给用户，
   *   不当作待处理弹窗；
   * - 缺字段的弹出事件也按「有弹窗」处理（与 Chrome 动作层一致）：宁可多挡，也不能在不知情时往被阻塞的页面发命令；
   * - 用户点掉原生框会收到关闭事件，状态随之清掉、不再挡后续动作。
   */
  private onDebuggerMessage(guest: WebContents, method: unknown, params: unknown): void {
    if (method === "Page.javascriptDialogOpening") {
      const record = isBrowserRecord(params) ? params : {};
      if (record.type === "beforeunload") return;
      const state = this.dialogStateOf(guest);
      state.open = {
        type: typeof record.type === "string" ? record.type : "unknown",
        message: typeof record.message === "string" ? record.message : "",
      };
      for (const wake of [...state.waiters]) wake();
    } else if (method === "Page.javascriptDialogClosed") {
      const state = this.dialogStates.get(guest);
      if (state) state.open = null;
    }
  }

  /** 弹窗挂着时的拒绝结果：类型与文字放进 details，由渲染进程包进不可信边界交给模型。 */
  private dialogPending(guest: WebContents): Result<never> | null {
    const open = this.dialogStates.get(guest)?.open;
    return open ? agentError("browser_agent_dialog_pending", { details: { ...open } }) : null;
  }

  /** 写动作成功后的结果：页面此刻挂着弹窗（动作引出来的）就带上它，没有就是 null。 */
  private actionResult(guest: WebContents): BrowserAgentActionResult {
    const open = this.dialogStates.get(guest)?.open;
    return open ? { dialog: { ...open } } : null;
  }

  /**
   * 写动作执行中弹出了弹窗：动作已经发生（比如点击引出了 confirm），按成功返回并带上弹窗，
   * 让模型知道要请用户点掉它；不是弹窗打断的返回 null，交给 failure 处理。
   */
  private interrupted(error: unknown): Result<BrowserAgentActionResult> | null {
    return error instanceof DialogInterruption ? ok({ dialog: { ...error.dialog } }) : null;
  }

  /**
   * 拷一张画面，瞬态失败就重试；给了 rect（CSS 像素）就只拷这一块（区域截图）。
   *
   * Guest 刚落回视口、合成表面还没备好的那一瞬，`capturePage` 会以 UnknownVizError
   * 拒绝——实测十轮里有两轮撞上，重试一次全都拿到了画面，没有一轮需要第三次。
   *
   * 只对 reject 重试：真挂住的时候它既不 resolve 也不 reject，由外层时限截断，
   * 不会在一个挂起的拷贝请求上再叠一个。
   */
  private async capturePageWithRetry(
    guest: WebContents,
    rect?: { x: number; y: number; width: number; height: number },
  ): Promise<NativeImage> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= SCREENSHOT_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await (rect ? guest.capturePage(rect) : guest.capturePage());
      } catch (error) {
        lastError = error;
        if (attempt < SCREENSHOT_RETRY_ATTEMPTS) await delay(SCREENSHOT_RETRY_DELAY_MS);
      }
    }
    throw lastError;
  }

  /**
   * 页面的 CSS 视口（innerWidth / innerHeight）；取不到时返回 null。
   * 用 innerWidth 而不是布局视口：capturePage 拷的是整个 webview（含滚动条区域），两者口径一致，
   * 截图像素与它之比就是 scale；坐标参照与执行时的视口检查也用同一个口径。
   * 已知限制：innerWidth / innerHeight 是页面脚本可以改写的值；页面改写它最多只能弄乱
   * 它自己的截图比例与坐标换算（点不准自己的页面），碰不到页面以外的东西。
   */
  private async cssViewport(guest: WebContents): Promise<CssSize | null> {
    try {
      const value = await this.evaluate(guest, "({ width: window.innerWidth, height: window.innerHeight })");
      const record = isBrowserRecord(value) ? value : {};
      const { width, height } = record;
      return typeof width === "number" && width > 0 && typeof height === "number" && height > 0 ? { width, height } : null;
    } catch (error) {
      // 超时不能吞：页面已经卡死，照样交回截图会让模型以为页面正常可操作；弹窗打断同理
      rethrowIfFatal(error);
      return null;
    }
  }

  /**
   * 把 Agent 光标事件发给持有这个 webview 的窗口。
   *
   * 经 `hostWebContents` 直达宿主，不另建映射；宿主已销毁或 Guest 不是 webview
   * 时静默跳过——光标只是提示，缺了不能让点击本身失败。
   */
  private sendPointer(guest: WebContents, point: { x: number; y: number }, phase: "move" | "click"): void {
    const host = guest.hostWebContents;
    if (!host || host.isDestroyed()) return;
    const payload: BrowserGuestEvent = {
      type: "agent-pointer",
      guestWebContentsId: guest.id,
      x: point.x,
      y: point.y,
      phase,
    };
    emit(host, browserGuestIpc.guestEvent, payload);
  }

  /**
   * 光标先飞到目标点，停一拍再交给调用方按下。
   * 停顿与渲染进程光标的位移动画同长（共用常量 AGENT_CURSOR_STYLE.travelMs）：没有这一拍，
   * 光标出现时点击已经完成，用户看到的只是页面突然变了；每步多这点延迟换来「去哪、按了」两拍可读。
   */
  private async movePointer(guest: WebContents, point: { x: number; y: number }): Promise<void> {
    this.sendPointer(guest, point, "move");
    await delay(AGENT_CURSOR_STYLE.travelMs);
  }

  /**
   * 三击选中输入框全部内容。
   *
   * 一组按下/抬起、`clickCount: 3` —— clickCount 是「这是连击的第几下」，Chromium
   * 据此决定选词还是选行，不需要真的发三组事件。这个形式是实测验证过的那一个。
   */
  private async click3(guest: WebContents, point: { x: number; y: number }): Promise<void> {
    const base = { x: point.x, y: point.y, button: "left" as const, clickCount: 3 };
    await this.cdp(guest, "Input.dispatchMouseEvent", { type: "mousePressed", ...base });
    await this.cdp(guest, "Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
  }

  /**
   * 向当前焦点元素下发 `selectAll` 编辑命令。
   *
   * 走 `Input.dispatchKeyEvent` 的 `commands` 字段而不是 Cmd/Ctrl+A：修饰键组合在 macOS 上
   * 由宿主菜单层翻译，进程内 CDP 到不了那里（实测选中 0 字符）；`commands` 直接交给
   * 渲染进程的编辑器执行。失败不阻断：三击已经选中了普通输入框的内容。
   * 超时除外：页面已经卡死，继续插入文字只会在页面恢复后落到不确定的位置。
   */
  private async selectAll(guest: WebContents): Promise<void> {
    try {
      await this.cdp(guest, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        commands: ["selectAll"],
      });
      await this.cdp(guest, "Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA" });
    } catch (error) {
      rethrowIfFatal(error);
      // 见方法注释
    }
  }

  /** 等页面停止加载，上限与 wait 工具一致；超时不报错，把当下状态如实交回。 */
  private async waitUntilIdle(guest: WebContents): Promise<void> {
    const deadline = Date.now() + BROWSER_AGENT_WAIT_TIMEOUT_MS;
    // 先让出一拍：goBack / reload / Page.navigate 之后 isLoading 要到下一轮事件循环才翻成 true
    await delay(WAIT_POLL_INTERVAL_MS);
    while (Date.now() < deadline) {
      if (guest.isDestroyed() || !guest.isLoading()) return;
      await delay(WAIT_POLL_INTERVAL_MS);
    }
  }

  /**
   * 发一条调试命令，带统一时限。
   *
   * 超时后断开调试连接（参考 Codex 内置浏览器的做法）：挂着的命令随断开立刻被拒绝，
   * 不会在会话里越积越多；下一条命令进来时 openSession 重新附加。实测断开不影响页面：
   * 超时前已发出的输入事件在页面恢复后仍会生效，元素引用（backendNodeId）也不失效，
   * 所以这里不作废元素引用。
   */
  private async cdp(
    guest: WebContents,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const state = this.dialogStateOf(guest);
    // 弹窗已经挂着就不再往页面发命令（发了也只会卡在页面里，等用户点掉弹窗才执行）
    if (state.open) throw new DialogInterruption({ ...state.open });
    const sent = guest.debugger.sendCommand(method, params);
    try {
      return await withCommandTimeout(
        this.untilDialog(state, sent),
        this.cdpCommandTimeoutMs,
        method,
      );
    } catch (error) {
      if (error instanceof BrowserCommandTimeoutError) this.detachAfterTimeout(guest, error);
      throw error;
    }
  }

  /**
   * 命令与「页面弹出弹窗」竞速：弹窗先到就不再等这条命令（与 Chrome 动作层的 interrupting 同一做法）。
   *
   * 被弹窗阻塞的命令留在页面里，弹窗处理后才返回；那时结果已经没人要了，吞掉它免得成为未处理的拒绝。
   * 不竞速的话只能等满命令时限，再断开调试连接——弹窗一直挂着，模型却只看到一次超时。
   */
  private untilDialog<T>(state: GuestDialogState, command: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // 发命令的同一拍里弹窗就已经出现（命令发出前查过没有弹窗）：同样算这条命令引出的
      if (state.open) {
        command.catch(() => {});
        reject(new DialogInterruption({ ...state.open }));
        return;
      }
      const wake = () => {
        state.waiters.delete(wake);
        command.catch(() => {});
        reject(new DialogInterruption({ ...state.open! }));
      };
      state.waiters.add(wake);
      command.then(
        (value) => {
          state.waiters.delete(wake);
          resolve(value);
        },
        (error: unknown) => {
          state.waiters.delete(wake);
          reject(error);
        },
      );
    });
  }

  private detachAfterTimeout(guest: WebContents, timeout: BrowserCommandTimeoutError): void {
    console.warn("[BrowserAgent] 调试命令超时，断开调试连接", {
      method: timeout.method,
      timeoutMs: timeout.timeoutMs,
    });
    try {
      if (!guest.isDestroyed()) this.detachDebugger(guest);
    } catch (error) {
      // 断开只为清掉挂着的命令，失败了也不改变「这次超时」的结论
      console.warn("[BrowserAgent] 超时后断开调试连接失败", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 在页面主世界执行固定表达式，按值取回结果。
   *
   * 走 Runtime.evaluate 而不是 executeJavaScript：后者不经调试通道，套不上统一时限。
   * 求值与异常转换的细节在 cdp-actions（Chrome 通道共用）。
   */
  private evaluate(guest: WebContents, expression: string): Promise<unknown> {
    return evaluateValue(this.cdpContext(guest), expression);
  }

  /** 共用的「发调试命令」层所需的上下文：命令走本类的 cdp（带统一时限），超时与弹窗打断不能吞。 */
  private cdpContext(guest: WebContents): CdpContext {
    return {
      send: (method, params) => this.cdp(guest, method, params),
      isFatal: (error) => error instanceof BrowserCommandTimeoutError || error instanceof DialogInterruption,
    };
  }

  /**
   * 把命令异常分成三类交回：超时、执行中页面被销毁、其它失败。
   *
   * 三类对模型的下一步不同：超时要先确认页面状态、不要重复刚才的操作；
   * 页面没了要重新加载；其它失败按调用方给的错误码处理。
   */
  private async failure(
    guest: WebContents,
    code: AgentError,
    error: unknown,
  ): Promise<Result<never>> {
    // 读类动作（取结构、读正文、截图……）中途被弹窗打断：没有结果可交，按弹窗挡住处理
    if (error instanceof DialogInterruption) {
      return agentError("browser_agent_dialog_pending", { details: { ...error.dialog } });
    }
    if (error instanceof BrowserCommandTimeoutError) {
      return agentError("browser_agent_command_timeout", {
        message: error.message,
        details: { method: error.method, timeoutMs: error.timeoutMs },
      });
    }
    // 移除 webview 时挂着的命令先被拒绝，Guest 要到下一个宏任务才标记为已销毁（实测时序）；
    // 不让出这一拍，页面没了会被误报成普通的命令失败
    await delay(0);
    if (guest.isDestroyed()) return agentError("browser_agent_guest_unavailable");
    return this.commandFailed(code, error);
  }

  private commandFailed(code: AgentError, error: unknown): Result<never> {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[BrowserAgent] CDP 命令失败", { code, message });
    return agentError(code, { message });
  }
}

/**
 * 吞错的地方只吞普通失败：超时说明页面已经卡死，吞掉就会拿着不可信的结果继续往下走；
 * 弹窗打断说明页面已被阻塞，吞掉就会接着往被阻塞的页面发命令。
 */
function rethrowIfFatal(error: unknown): void {
  if (error instanceof BrowserCommandTimeoutError || error instanceof DialogInterruption) throw error;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 每 16 毫秒读一次视口，直到 reached 成立或满 1 秒；返回最后一次读到的视口（一次都没读到返回 null）。
 * 读失败就不再等（参考 Codex 的做法），超时、弹窗打断照常抛出——页面已经卡死或被挡住，不能拿着不可信的状态往下走。
 */
async function pollViewport(
  read: () => Promise<CssSize | null>,
  reached: (viewport: CssSize) => boolean,
): Promise<CssSize | null> {
  const deadline = Date.now() + CAPTURE_SURFACE_WAIT_MS;
  let last: CssSize | null = null;
  do {
    let viewport: CssSize | null;
    try {
      viewport = await read();
    } catch (error) {
      rethrowIfFatal(error);
      return last;
    }
    if (viewport) {
      last = viewport;
      if (reached(viewport)) return viewport;
    }
    await delay(CAPTURE_SURFACE_POLL_MS);
  } while (Date.now() < deadline);
  return last;
}

/**
 * 整页截图的视口是否撑到了目标：高度不小于目标，宽度最多比目标少一条滚动条（各留读数取整的容差）。
 * 「撑到位」与「截全了没有」用同一个判据。
 */
function coversCaptureTarget(viewport: CssSize, target: CssSize): boolean {
  return viewport.width >= target.width - SCROLLBAR_ALLOWANCE_PX - VIEWPORT_TOLERANCE_PX
    && viewport.height >= target.height - VIEWPORT_TOLERANCE_PX;
}

/** 撑大复原之后，视口是否缩回了原尺寸：不再比原来大，宽度同样允许少一条滚动条（复原后可能多出一条）。 */
function backToViewport(viewport: CssSize, original: CssSize): boolean {
  return coversCaptureTarget(viewport, original)
    && viewport.width <= original.width + VIEWPORT_TOLERANCE_PX
    && viewport.height <= original.height + VIEWPORT_TOLERANCE_PX;
}

/**
 * capturePage 交回的是不是空图（宽或高为 0）。guest 视口是 0 宽时 capturePage 立刻交回空图而不报错，
 * 照常交回会变成 status ok、宽高为 0 的截图。NativeImage 的 isEmpty() 与「尺寸为 0」是同一回事，这里只看尺寸。
 */
function isEmptyCapture(image: NativeImage): boolean {
  const size = image.getSize();
  return !(size.width > 0) || !(size.height > 0);
}

/** 空图按命令失败交回，说明原因；模型可以重试，不当成成功的截图。 */
function emptyCaptureError(): Result<never> {
  return agentError("browser_agent_command_failed", { message: "empty screenshot: the page had no visible size when captured" });
}

/** 按最长边上限缩小并编码成 JPEG；返回缩小后的图片尺寸。 */
function encodeScreenshot(image: NativeImage): { dataUrl: string; width: number; height: number } {
  const raw = image.getSize();
  const targetWidth = screenshotTargetWidth(raw.width, raw.height, SCREENSHOT_MAX_EDGE);
  const resized = targetWidth < raw.width ? image.resize({ width: targetWidth, quality: "good" }) : image;
  const size = resized.getSize();
  // JPEG 没有 alpha 通道，透明会被编码成纯黑。这里能直接编码，是因为 Guest 在
  // attach 时就关掉了背景透明（见 BrowserGuestManager），capturePage 拿到的总是不透明画面。
  return {
    dataUrl: `data:image/jpeg;base64,${resized.toJPEG(SCREENSHOT_QUALITY).toString("base64")}`,
    width: size.width,
    height: size.height,
  };
}

/** scale 保留三位小数，够模型换算，又不把浮点噪声带进结果。 */
function roundScale(value: number): number {
  return Number(value.toFixed(3));
}

/** 从 Page.getLayoutMetrics 里取 CSS 视口与整页尺寸（新字段优先，旧字段兜底）；缺了就是 null。 */
function layoutMetrics(value: unknown): { viewport: CssSize | null; content: CssSize | null } {
  const record = isBrowserRecord(value) ? value : {};
  const pick = (...keys: string[]) => keys.map((key) => record[key]).find(isBrowserRecord);
  const visual = pick("cssVisualViewport", "visualViewport", "cssLayoutViewport", "layoutViewport");
  const content = pick("cssContentSize", "contentSize");
  const size = (width: unknown, height: unknown): CssSize | null => (
    typeof width === "number" && width > 0 && typeof height === "number" && height > 0 ? { width, height } : null
  );
  return {
    viewport: visual ? size(visual.clientWidth, visual.clientHeight) : null,
    content: content ? size(content.width, content.height) : null,
  };
}
