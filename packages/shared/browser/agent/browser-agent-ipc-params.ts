/**
 * Agent 浏览器 IPC 的入参校验。
 *
 * 这是 Renderer → 主进程的信任边界：`webContents.fromId` 能拿到应用里任意 WebContents，
 * 参数形状不卡死，一个越界的 id 就能把 CDP 命令打到主窗口上去。
 * 白名单校验（这个 id 是不是受管 Guest）在 `BrowserGuestManager` 侧，这里只负责形状。
 *
 * 一律走严格白名单：多余字段直接拒绝，不做「忽略未知字段」的宽容处理。
 */

import {
  isBrowserRecord,
  isBrowserSafeInteger,
  isBrowserTabId,
  firstUnknownBrowserField,
  hasOwnBrowserField,
} from "../browser-schema.ts";
import { checkAgentNavigationUrl } from "./browser-url-policy.ts";
import { normalizeSiteOrigin } from "../browser-site-origin.ts";

export type BrowserAgentParamsErrorCode =
  | "invalid-target"
  | "invalid-ref"
  | "invalid-click"
  | "invalid-text"
  | "invalid-key"
  | "invalid-select"
  | "invalid-upload"
  | "invalid-scroll"
  | "invalid-navigation"
  | "invalid-wait"
  // 坐标（编号与坐标二选一、坐标成对且为有限数）、截图参数（整页与区域互斥、区域形状）、拖拽起终点
  | "invalid-coordinate"
  | "invalid-screenshot"
  | "invalid-drag";

export type BrowserAgentParamsResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: BrowserAgentParamsErrorCode };

export interface BrowserAgentTarget {
  tabId: string;
  webContentsId: number;
  /**
   * 审批时的站点，由主进程在执行前核对页面实际站点，不一致报 page_navigated。三种取值：
   * - 规范化后的 http(s) origin：执行时页面必须仍在这个站点；
   * - null：审批时页面没有站点（about:blank、本机文件），执行时必须仍然没有站点——
   *   否则页面在这期间跳到了某个站点，动作就落在了一个谁都没审批过的站点上；
   * - 不出现：不核对（按网址打开 / 跳转，审批的是目标网址本身）。
   */
  expectedOrigin?: string | null;
  /**
   * 渲染进程为这条命令把标签挪进了 armed 落点（不可见标签临时留进窗口、透明），
   * 值是落点函数算出的这个标签此刻的落点 CSS 尺寸。webview 尺寸变了要过一阵才同步到 guest，
   * 主进程据此先等 guest 视口真正变到这个尺寸再截图或换算坐标；可见标签不带，不白等。
   */
  armed?: BrowserAgentArmedSize;
}

/** armed 落点的 CSS 尺寸（宽高都大于 0）。 */
export interface BrowserAgentArmedSize {
  width: number;
  height: number;
}

export interface BrowserAgentRefAction extends BrowserAgentTarget {
  /** 已去掉 `@` 前缀的裸 ref。 */
  ref: string;
}

export type BrowserAgentMouseButton = "left" | "right";

/**
 * 指针类动作的落点——元素编号与坐标二选一。
 * 坐标是这个标签最近一次视口截图上的像素位置，由主进程按参照截图换算成 CSS 像素；
 * 越界、没有参照要读主进程状态，不在这里判。
 */
export type BrowserAgentPointer = { ref: string } | { x: number; y: number };

export type BrowserAgentClickAction = BrowserAgentTarget & BrowserAgentPointer & {
  button: BrowserAgentMouseButton;
  /** 1 为单击，2 为双击。 */
  clickCount: 1 | 2;
};

export interface BrowserAgentFillAction extends BrowserAgentRefAction {
  text: string;
}

/**
 * 逐字输入：与 fill 不同，文本不能为空——空串没有「逐字」可言。
 * 编号可省略，省略时输入到页面当前获得焦点的元素（比如先按坐标点进跨站内嵌页的输入框）。
 */
export type BrowserAgentTypeAction = BrowserAgentTarget & { ref?: string; text: string };

export interface BrowserAgentSelectAction extends BrowserAgentRefAction {
  /** 要选中的选项，按 value 或可见文本匹配。 */
  value: string;
}

export interface BrowserAgentUploadAction extends BrowserAgentRefAction {
  /** 绝对路径。是否存在由主进程检查，这里只管形状。 */
  paths: string[];
}

export interface BrowserAgentPressAction extends BrowserAgentTarget {
  key: BrowserAgentKey;
  modifiers: BrowserAgentModifier[];
}

/**
 * 滚动可以横向（deltaX）、纵向（deltaY），至少给一个，缺的方向由主进程按 0 发；
 * 落点 x、y 可选、成对出现（参照截图上的像素），不给就落在视口中心。
 */
export interface BrowserAgentScrollAction extends BrowserAgentTarget {
  deltaX?: number;
  deltaY?: number;
  x?: number;
  y?: number;
}

export type BrowserAgentNavigateAction =
  | (BrowserAgentTarget & { action: "open"; url: string })
  | (BrowserAgentTarget & { action: "back" | "forward" | "reload" });

export type BrowserAgentWaitAction =
  | (BrowserAgentTarget & { until: "load" })
  | (BrowserAgentTarget & { until: "text"; text: string });

/** 只查前进 / 后退会去到哪一条记录，不导航。 */
export type BrowserAgentHistoryPeek = BrowserAgentTarget & { direction: "back" | "forward" };

/**
 * 等待的内部上限，不作为参数暴露给模型。
 *
 * 「不使用裸超时」说的是模型不该靠 sleep 来赌页面就绪，不是说等待可以无限期挂着：
 * 页面永远不满足条件时必须有个头，否则一次工具调用会拖死整个 turn。
 */
export const BROWSER_AGENT_WAIT_TIMEOUT_MS = 15_000;

/**
 * 单条调试命令的时限，取值参考 Codex 桌面版的内置浏览器（同为 Electron）；
 * 实测 9 万 DOM 节点的页面生成无障碍树约 16 秒，仍在这个时限内。
 */
export const BROWSER_AGENT_COMMAND_TIMEOUT_MS = 20_000;

/**
 * 允许 Agent 发送的按键。
 *
 * 限成白名单不是因为按键本身危险，而是 Electron 的 `sendInputEvent` 需要
 * 正确的 keyCode 名称，只有映射表里有的键才发得对。
 */
export const BROWSER_AGENT_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
] as const;

export type BrowserAgentKey = (typeof BROWSER_AGENT_KEYS)[number];

/**
 * 修饰键用 Electron `sendInputEvent` 的命名。
 *
 * 只配功能键、不开放字母键：Shift+Enter、Ctrl+Enter、Shift+Tab 这类组合走渲染进程就能生效，
 * 而 Cmd+A / Cmd+C 在 macOS 上要经宿主菜单层翻译成编辑命令，`sendInputEvent` 到不了那一层，
 * 开放了也只是个看起来能用的假开关。全选走 fill，复制粘贴走 read，不需要快捷键。
 */
export const BROWSER_AGENT_MODIFIERS = ["control", "shift", "alt", "meta"] as const;

export type BrowserAgentModifier = (typeof BROWSER_AGENT_MODIFIERS)[number];

export const BROWSER_AGENT_MAX_TEXT_LENGTH = 32_768;
/** 一次滚动的上限，按超长页面的量级取值，防止传入天文数字。 */
export const BROWSER_AGENT_MAX_SCROLL_DELTA = 20_000;
/** 一次上传的文件数上限。真实表单很少超过个位数，上限只为挡住失控的参数。 */
export const BROWSER_AGENT_MAX_UPLOAD_FILES = 20;

/**
 * 上传路径的形状：1～20 个绝对路径。只收绝对路径：相对路径相对于谁（主进程 cwd 还是项目目录）说不清，宁可让模型补全。
 * 主进程解析与渲染进程在要权限前的预检共用这一份。
 */
export function isAgentUploadPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= BROWSER_AGENT_MAX_UPLOAD_FILES
    && value.every((path) => typeof path === "string" && path.length > 0 && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)));
}

const REF_PATTERN = /^@?e\d{1,4}$/;
const ALLOWED_KEYS = new Set<string>(BROWSER_AGENT_KEYS);
const ALLOWED_MODIFIERS = new Set<string>(BROWSER_AGENT_MODIFIERS);

type TargetParse =
  | { ok: true; record: Record<string, unknown>; target: BrowserAgentTarget }
  | { ok: false };

/**
 * 目标校验一律先于业务字段：目标不合法时报 `invalid-target` 而不是 `invalid-ref`，
 * 否则错误码会把调用方引到「换个 ref 再试」，而真正的问题是标签根本不对。
 */
function parseTarget(value: unknown, extraFields: readonly string[]): TargetParse {
  if (!isBrowserRecord(value)) return { ok: false };
  if (firstUnknownBrowserField(value, ["tabId", "webContentsId", "expectedOrigin", "armed", ...extraFields])) {
    return { ok: false };
  }
  if (!isBrowserTabId(value.tabId)) return { ok: false };
  // 最小值取 1：WebContents id 从 1 开始，0 和负数都不可能是真实 Guest
  if (!isBrowserSafeInteger(value.webContentsId, 1)) return { ok: false };
  // 给了审批时的站点就必须是一个站点（不是带路径的网址），或者 null（「必须仍然没有站点」）；
  // 其他坏值拒绝，不能当作「没带」而跳过核对
  const target: BrowserAgentTarget = { tabId: value.tabId, webContentsId: value.webContentsId };
  if (hasOwnBrowserField(value, "expectedOrigin")) {
    if (value.expectedOrigin === null) {
      target.expectedOrigin = null;
    } else {
      const expectedOrigin = normalizeSiteOrigin(value.expectedOrigin);
      if (!expectedOrigin) return { ok: false };
      target.expectedOrigin = expectedOrigin;
    }
  }
  // armed 落点尺寸：给了就必须是两个正的有限数、没有多余字段；坏值拒绝，不能当作「没带」而跳过等待
  if (hasOwnBrowserField(value, "armed")) {
    const armed = parseArmedSize(value.armed);
    if (!armed) return { ok: false };
    target.armed = armed;
  }
  return { ok: true, record: value, target };
}

function parseArmedSize(value: unknown): BrowserAgentArmedSize | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, ["width", "height"])) return null;
  const { width, height } = value;
  if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseRef(value: unknown): string | null {
  if (typeof value !== "string" || !REF_PATTERN.test(value)) return null;
  return value.startsWith("@") ? value.slice(1) : value;
}

type RefParse =
  | { ok: true; record: Record<string, unknown>; base: BrowserAgentRefAction }
  | { ok: false; code: "invalid-target" | "invalid-ref" };

function parseRefTarget(value: unknown, extraFields: readonly string[]): RefParse {
  const parsed = parseTarget(value, ["ref", ...extraFields]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const ref = parseRef(parsed.record.ref);
  if (!ref) return { ok: false, code: "invalid-ref" };
  return { ok: true, record: parsed.record, base: { ...parsed.target, ref } };
}

export function parseAgentTarget(value: unknown): BrowserAgentParamsResult<BrowserAgentTarget> {
  const parsed = parseTarget(value, []);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  return { ok: true, value: parsed.target };
}

export function parseAgentRefAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentRefAction> {
  const parsed = parseRefTarget(value, []);
  if (!parsed.ok) return parsed;
  return { ok: true, value: parsed.base };
}

/**
 * 编号与坐标二选一。都给、都不给、坐标只给一半、坐标不是有限数都拒绝——
 * 校验在这里卡死，主进程不必猜「到底按哪一个点」。
 */
type PointerParse =
  | { ok: true; pointer: BrowserAgentPointer }
  | { ok: false; code: "invalid-ref" | "invalid-coordinate" };

function parsePointer(record: Record<string, unknown>): PointerParse {
  const hasRef = hasOwnBrowserField(record, "ref");
  const hasX = hasOwnBrowserField(record, "x");
  const hasY = hasOwnBrowserField(record, "y");
  if (hasRef && (hasX || hasY)) return { ok: false, code: "invalid-coordinate" };
  if (hasRef) {
    const ref = parseRef(record.ref);
    return ref ? { ok: true, pointer: { ref } } : { ok: false, code: "invalid-ref" };
  }
  if (!isFiniteNumber(record.x) || !isFiniteNumber(record.y)) return { ok: false, code: "invalid-coordinate" };
  return { ok: true, pointer: { x: record.x, y: record.y } };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parseAgentClickAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentClickAction> {
  const parsed = parseTarget(value, ["ref", "x", "y", "button", "clickCount"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const pointer = parsePointer(parsed.record);
  if (!pointer.ok) return pointer;
  // 两个字段都可省略，省略即普通左键单击；给了就必须是白名单里的值
  const button = hasOwnBrowserField(parsed.record, "button") ? parsed.record.button : "left";
  const clickCount = hasOwnBrowserField(parsed.record, "clickCount")
    ? parsed.record.clickCount
    : 1;
  if (button !== "left" && button !== "right") return { ok: false, code: "invalid-click" };
  if (clickCount !== 1 && clickCount !== 2) return { ok: false, code: "invalid-click" };
  return { ok: true, value: { ...parsed.target, ...pointer.pointer, button, clickCount } };
}

/** 悬停的编号与坐标二选一。 */
export function parseAgentHoverAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentHoverAction> {
  const parsed = parseTarget(value, ["ref", "x", "y"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const pointer = parsePointer(parsed.record);
  if (!pointer.ok) return pointer;
  return { ok: true, value: { ...parsed.target, ...pointer.pointer } };
}

export function parseAgentFillAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentFillAction> {
  const parsed = parseRefTarget(value, ["text"]);
  if (!parsed.ok) return parsed;
  const text = parsed.record.text;
  // 空串是合法的：清空输入框
  if (typeof text !== "string" || text.length > BROWSER_AGENT_MAX_TEXT_LENGTH) {
    return { ok: false, code: "invalid-text" };
  }
  return { ok: true, value: { ...parsed.base, text } };
}

export function parseAgentTypeAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentTypeAction> {
  const parsed = parseTarget(value, ["ref", "text"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  // 编号可省略（输入到当前焦点）；给了就必须是合法编号
  let ref: string | null = null;
  if (hasOwnBrowserField(parsed.record, "ref")) {
    ref = parseRef(parsed.record.ref);
    if (!ref) return { ok: false, code: "invalid-ref" };
  }
  const text = parsed.record.text;
  if (typeof text !== "string" || !text || text.length > BROWSER_AGENT_MAX_TEXT_LENGTH) {
    return { ok: false, code: "invalid-text" };
  }
  return { ok: true, value: { ...parsed.target, ...(ref ? { ref } : {}), text } };
}

export function parseAgentSelectAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentSelectAction> {
  const parsed = parseRefTarget(value, ["value"]);
  if (!parsed.ok) return parsed;
  const option = parsed.record.value;
  // 空串匹配不到任何选项，也不应被当成「清空选择」——原生 select 没有这个语义
  if (typeof option !== "string" || !option || option.length > BROWSER_AGENT_MAX_TEXT_LENGTH) {
    return { ok: false, code: "invalid-select" };
  }
  return { ok: true, value: { ...parsed.base, value: option } };
}

export function parseAgentUploadAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentUploadAction> {
  const parsed = parseRefTarget(value, ["paths"]);
  if (!parsed.ok) return parsed;
  const paths = parsed.record.paths;
  if (!isAgentUploadPaths(paths)) return { ok: false, code: "invalid-upload" };
  return { ok: true, value: { ...parsed.base, paths: [...paths] } };
}

export function parseAgentPressAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentPressAction> {
  const parsed = parseTarget(value, ["key", "modifiers"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const key = parsed.record.key;
  if (typeof key !== "string" || !ALLOWED_KEYS.has(key)) {
    return { ok: false, code: "invalid-key" };
  }
  const rawModifiers = hasOwnBrowserField(parsed.record, "modifiers")
    ? parsed.record.modifiers
    : [];
  if (!Array.isArray(rawModifiers) || rawModifiers.length > BROWSER_AGENT_MODIFIERS.length) {
    return { ok: false, code: "invalid-key" };
  }
  const modifiers = new Set<BrowserAgentModifier>();
  for (const modifier of rawModifiers) {
    if (typeof modifier !== "string" || !ALLOWED_MODIFIERS.has(modifier)) {
      return { ok: false, code: "invalid-key" };
    }
    modifiers.add(modifier as BrowserAgentModifier);
  }
  return {
    ok: true,
    value: { ...parsed.target, key: key as BrowserAgentKey, modifiers: [...modifiers] },
  };
}

export function parseAgentScrollAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentScrollAction> {
  const parsed = parseTarget(value, ["deltaX", "deltaY", "x", "y"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const { record } = parsed;
  const hasDeltaX = hasOwnBrowserField(record, "deltaX");
  const hasDeltaY = hasOwnBrowserField(record, "deltaY");
  // 两个方向至少给一个：都不给等于什么都没滚，放行只会让模型以为滚过了
  if (!hasDeltaX && !hasDeltaY) return { ok: false, code: "invalid-scroll" };
  if ((hasDeltaX && !isScrollDelta(record.deltaX)) || (hasDeltaY && !isScrollDelta(record.deltaY))) {
    return { ok: false, code: "invalid-scroll" };
  }
  const hasX = hasOwnBrowserField(record, "x");
  const hasY = hasOwnBrowserField(record, "y");
  if (hasX !== hasY) return { ok: false, code: "invalid-coordinate" };
  if (hasX && (!isFiniteNumber(record.x) || !isFiniteNumber(record.y))) return { ok: false, code: "invalid-coordinate" };
  return {
    ok: true,
    value: {
      ...parsed.target,
      // 只带给出的方向：缺的方向由控制器按 0 发，载荷里不凭空多出字段
      ...(hasDeltaX ? { deltaX: record.deltaX as number } : {}),
      ...(hasDeltaY ? { deltaY: record.deltaY as number } : {}),
      ...(hasX ? { x: record.x as number, y: record.y as number } : {}),
    },
  };
}

function isScrollDelta(value: unknown): value is number {
  return isFiniteNumber(value) && Math.abs(value) <= BROWSER_AGENT_MAX_SCROLL_DELTA;
}

export function parseAgentWaitAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentWaitAction> {
  const parsed = parseTarget(value, ["until", "text"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };

  const until = parsed.record.until;
  if (until === "load") {
    // 带 text 说明调用方其实想等文本，放行会让它以为等到了那段文本
    if (hasOwnBrowserField(parsed.record, "text")) {
      return { ok: false, code: "invalid-wait" };
    }
    return { ok: true, value: { ...parsed.target, until: "load" } };
  }
  if (until !== "text") return { ok: false, code: "invalid-wait" };

  const text = parsed.record.text;
  // 空串会立刻匹配任何页面，等于没等
  if (typeof text !== "string" || !text || text.length > BROWSER_AGENT_MAX_TEXT_LENGTH) {
    return { ok: false, code: "invalid-wait" };
  }
  return { ok: true, value: { ...parsed.target, until: "text", text } };
}

export function parseAgentNavigateAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentNavigateAction> {
  const parsed = parseTarget(value, ["action", "url"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };

  const action = parsed.record.action;
  if (action === "back" || action === "forward" || action === "reload") {
    // 前进、后退、刷新带 url 说明调用方把两种意图混在一起了，放行会让人以为 url 生效过
    if (hasOwnBrowserField(parsed.record, "url")) {
      return { ok: false, code: "invalid-navigation" };
    }
    return { ok: true, value: { ...parsed.target, action } };
  }
  if (action !== "open" || typeof parsed.record.url !== "string") {
    return { ok: false, code: "invalid-navigation" };
  }
  const verdict = checkAgentNavigationUrl(parsed.record.url);
  if (!verdict.ok) return { ok: false, code: "invalid-navigation" };
  return { ok: true, value: { ...parsed.target, action: "open", url: verdict.url } };
}

export function parseAgentHistoryPeek(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentHistoryPeek> {
  const parsed = parseTarget(value, ["direction"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const direction = parsed.record.direction;
  if (direction !== "back" && direction !== "forward") return { ok: false, code: "invalid-navigation" };
  return { ok: true, value: { ...parsed.target, direction } };
}

// —— 坐标动作与截图参数 ——

/** 悬停：ref 与 x、y 二选一（x、y 是参照截图上的像素，主进程换算成 CSS 像素）。 */
export type BrowserAgentHoverAction = BrowserAgentTarget & BrowserAgentPointer;

/** 区域截图的范围：参照截图上的像素，宽高大于 0。 */
export interface BrowserAgentRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 截图：不带参数截视口；fullPage 与 region 互斥（region 是参照截图上的像素）。 */
export type BrowserAgentScreenshotAction = BrowserAgentTarget & {
  fullPage?: boolean;
  region?: BrowserAgentRegion;
};

/** 拖拽：起点、终点只用坐标（参照截图上的像素）。 */
export interface BrowserAgentDragAction extends BrowserAgentTarget {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

const REGION_FIELDS = ["x", "y", "width", "height"] as const;

/** 区域的形状：四个字段都是有限数、宽高大于 0、没有多余字段；是否落在参照截图里由主进程判。 */
function parseRegion(value: unknown): BrowserAgentRegion | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, REGION_FIELDS)) return null;
  if (!REGION_FIELDS.every((field) => isFiniteNumber(value[field]))) return null;
  const region = { x: value.x as number, y: value.y as number, width: value.width as number, height: value.height as number };
  return region.width > 0 && region.height > 0 ? region : null;
}

export function parseAgentScreenshotAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentScreenshotAction> {
  const parsed = parseTarget(value, ["fullPage", "region"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const { record } = parsed;
  const hasFullPage = hasOwnBrowserField(record, "fullPage");
  const hasRegion = hasOwnBrowserField(record, "region");
  // 整页与区域按「给没给」判互斥，与编号、坐标二选一同一口径
  if (hasFullPage && hasRegion) return { ok: false, code: "invalid-screenshot" };
  if (hasFullPage) {
    if (typeof record.fullPage !== "boolean") return { ok: false, code: "invalid-screenshot" };
    return { ok: true, value: { ...parsed.target, fullPage: record.fullPage } };
  }
  if (hasRegion) {
    const region = parseRegion(record.region);
    if (!region) return { ok: false, code: "invalid-screenshot" };
    return { ok: true, value: { ...parsed.target, region } };
  }
  return { ok: true, value: parsed.target };
}

export function parseAgentDragAction(
  value: unknown,
): BrowserAgentParamsResult<BrowserAgentDragAction> {
  const parsed = parseTarget(value, ["fromX", "fromY", "toX", "toY"]);
  if (!parsed.ok) return { ok: false, code: "invalid-target" };
  const { fromX, fromY, toX, toY } = parsed.record;
  if (!isFiniteNumber(fromX) || !isFiniteNumber(fromY) || !isFiniteNumber(toX) || !isFiniteNumber(toY)) {
    return { ok: false, code: "invalid-drag" };
  }
  return { ok: true, value: { ...parsed.target, fromX, fromY, toX, toY } };
}
