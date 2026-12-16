/**
 * 把对话流里连续的浏览器工具调用折成一个「已使用内置浏览器 / Chrome / 浏览器」条目。
 *
 * 一次网页任务通常是十几次 open / snapshot / click / fill 的连击，逐条铺在对话里
 * 只会淹没正文；用户关心的是「Agent 用了浏览器、现在还在用吗」，具体步骤在右栏的
 * 浏览器标签里本来就看得见。只合并相邻的调用：中间隔着正文或思考，就是两段活动。
 * 内置浏览器与 Chrome 共用 ftai_browser / browser_*，折叠行按实际用到的浏览器显示。
 */

import { toolDisplayTitle } from "@/lib/tool-display-title";
import type { ChatBlock, ChatItem } from "@/types";
import {
  BROWSER_AGENT_TOOL_NAMESPACE,
  BROWSER_KINDS,
  browserKindOfTabId,
  type BrowserKind,
} from "@shared/browser/agent/browser-agent-contract";

export type BrowserToolCallItem = Extract<ChatItem, { type: "dynamicToolCall" }>;

export interface BrowserActivityGroup {
  type: "browserActivity";
  /** 分组 key 取首条调用 id：流式追加后续调用时组件不重建。 */
  key: string;
  items: BrowserToolCallItem[];
}

export type ChatBlockOrBrowserActivity = ChatBlock | BrowserActivityGroup;

/**
 * 识别 `browser_screenshot` 调用。
 *
 * 截图与其他浏览器过程调用一样留在折叠的执行轨迹里；单独识别是为了让无标题的截图行仍各自作为一步
 * （不并进相邻的「已使用…浏览器」子组），并在轨迹行右侧缩略图与展开详情里按截图规则加载附件与灯箱。
 */
export function isBrowserScreenshotItem(item: ChatItem): boolean {
  return item.type === "dynamicToolCall"
    && item.namespace === BROWSER_AGENT_TOOL_NAMESPACE
    && item.tool === "browser_screenshot";
}

/** 会话里截图的附件地址：只在界面内部用，显示前按附件读成 data: URL（见 MessageImage）。 */
const ATTACHMENT_URL_PREFIX = "ftai-attachment:";

/** 宿主存下的截图附件 → 界面内部的地址（工具卡片的 inputImage 里放它）。 */
export function browserScreenshotAttachmentUrl(sessionId: string, attachmentId: string): string {
  return `${ATTACHMENT_URL_PREFIX}${encodeURIComponent(sessionId)}/${encodeURIComponent(attachmentId)}`;
}

/** 截图附件地址里的会话与附件；不是这种地址时为 null。 */
export function browserScreenshotAttachment(url: string): { sessionId: string; attachmentId: string } | null {
  if (!url.startsWith(ATTACHMENT_URL_PREFIX)) return null;
  const [sessionId, attachmentId, ...rest] = url.slice(ATTACHMENT_URL_PREFIX.length).split("/");
  if (!sessionId || !attachmentId || rest.length > 0) return null;
  return { sessionId: decodeURIComponent(sessionId), attachmentId: decodeURIComponent(attachmentId) };
}

/**
 * 判断截图结果里的图片地址是否允许渲染：只认旧版历史里的内联 data: URL，或会话里的截图附件地址。
 *
 * 远程地址一旦渲染就会从渲染进程外发请求，等于把用户在看什么透给图床；主进程侧同样拒收远程图，
 * 前端保持同一条边界。
 */
export function isBrowserScreenshotSource(url: string): boolean {
  return url.startsWith("data:image/") || browserScreenshotAttachment(url) !== null;
}

function isBrowserKind(value: unknown): value is BrowserKind {
  return (BROWSER_KINDS as readonly unknown[]).includes(value);
}

/** 工具调用的参数：只认普通对象，其余（缺失、数组、原始值）一律当没有。 */
export function argumentsRecord(item: { arguments?: unknown }): Record<string, unknown> | null {
  const args = item.arguments;
  return args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : null;
}

/**
 * 这次浏览器调用用的是哪个浏览器（供折叠文案用）。
 *
 * browser_open 看 browser 参数：不填算内置，取值认不出算认不出；其余工具看 tabId 前缀，
 * 前缀判据与工具层分派共用同一个（browserKindOfTabId）。browser_tabs 两边都列、不属于哪一个；
 * 非浏览器调用、旧的 ftai_chrome 调用（维持通用显示）与坏数据都返回 null，不抛错。
 */
export function browserOfToolCall(item: ChatItem): BrowserKind | null {
  if (item.type !== "dynamicToolCall" || item.namespace !== BROWSER_AGENT_TOOL_NAMESPACE) return null;
  const args = argumentsRecord(item);
  if (!args || item.tool === "browser_tabs") return null;
  if (item.tool === "browser_open") {
    if (args.browser === undefined) return "builtin";
    return isBrowserKind(args.browser) ? args.browser : null;
  }
  return browserKindOfTabId(args.tabId);
}

/**
 * 折叠行该显示哪种浏览器：按这一组里认出来的浏览器集合判断。
 *
 * 只有内置、或一个都没认出来时显示内置：没有 tabId 的旧调用、只列标签页的组都落在这里，
 * 旧记录照旧显示「已使用内置浏览器」。只有 Chrome 显示 Chrome，两种都有显示「浏览器」。
 */
export function browserOfItems(items: readonly ChatItem[]): BrowserKind | "mixed" {
  const used = new Set(items.map(browserOfToolCall).filter((kind): kind is BrowserKind => kind !== null));
  if (used.has("chrome")) return used.has("builtin") ? "mixed" : "chrome";
  return "builtin";
}

export function browserActivityBrowser(group: BrowserActivityGroup): BrowserKind | "mixed" {
  return browserOfItems(group.items);
}

export function isBrowserToolBlock(
  block: ChatBlock,
): block is Extract<ChatBlock, { type: "tool" }> & { item: BrowserToolCallItem } {
  return block.type === "tool"
    && block.item.type === "dynamicToolCall"
    && block.item.namespace === BROWSER_AGENT_TOOL_NAMESPACE
    && !isBrowserScreenshotItem(block.item);
}

export function collapseBrowserToolBlocks(
  blocks: readonly ChatBlock[],
): ChatBlockOrBrowserActivity[] {
  const out: ChatBlockOrBrowserActivity[] = [];
  for (const block of blocks) {
    // 明确的任务标题直接展示；旧调用继续按原规则合并。
    if (!isBrowserToolBlock(block) || toolDisplayTitle(block.item)) {
      out.push(block);
      continue;
    }
    const last = out[out.length - 1];
    if (last?.type === "browserActivity") {
      last.items.push(block.item);
      continue;
    }
    out.push({ type: "browserActivity", key: block.item.id, items: [block.item] });
  }
  return out;
}

/** 有一条还在跑就算进行中；全部结束后不区分成败——失败由模型自己重试或在正文里说明。 */
export function browserActivityRunning(group: BrowserActivityGroup): boolean {
  return group.items.some((item) => item.status === "inProgress");
}
