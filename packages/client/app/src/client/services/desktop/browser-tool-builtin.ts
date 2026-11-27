/**
 * 内置浏览器后端。
 *
 * 统一入口按标签页编号前缀把调用交到这里；这里只负责内置浏览器自己的流程（按站点要权限、
 * 发 IPC、超时后重建页面进程），交回统一的内部结果 `BrowserToolOutcome`，
 * 包边界、翻错误码、附提示都在宿主插件 browser（Rust 宿主） 里做，不在这里拼给模型的文字。
 */

import {
  BROWSER_AGENT_PAGE_TOOLS,
  isBrowserAgentPageTool,
  type BrowserAgentPageTool,
} from "@shared/browser/agent/browser-agent-contract";
import { BROWSER_READONLY_CATEGORIES } from "@shared/browser/agent/browser-action-policy";
import { BROWSER_AGENT_MAX_UPLOAD_FILES, type BrowserAgentArmedSize } from "@shared/browser/agent/browser-agent-ipc-params";
import { armedPlacementSize, isTabShownInWindow } from "../../lib/browser/browser-capture-visibility.ts";
import { normalizeSiteOrigin, siteOriginOf } from "@shared/browser/browser-site-origin";
import { callResult } from "../../lib/ipc.ts";
import type { InvokeContract } from "@shared/ipc/contract";
import type { IpcResult } from "@shared/ipc/result";
import { browserAgentIpc, type BrowserAgentCommand } from "@shared/ipc/browser-agent";
import type { BrowserTabTarget, BrowserToolContext, BrowserToolOutcome, BrowserToolTab } from "../browser-tool.service.ts";
import type { BrowserTabKeepPurpose } from "../../lib/browser/agent/browser-tab-lease.ts";
import { browserReadBody, permissionRefusal, screenshotOutcome } from "./browser-tool-result.ts";
import {
  invalidDragField,
  invalidOptionalRefField,
  invalidPointerField,
  invalidScreenshotField,
  invalidScrollField,
  isCoordinateAction,
} from "./browser-tool-params.ts";

/** 主进程错误码的前缀；传输层的兜底码（ipc_unavailable 等）不带它。 */
const MAIN_CODE_PREFIX = "browser_agent_";

/**
 * 生产环境的 `BrowserToolContext.invoke`：以信封模式发给主进程。
 *
 * 用信封模式：主进程的失败要以 {ok:false, error} 原样交给工具处理器，由它附上错误码与提示、
 * 记录超时、决定是否重建；失败即抛异常的 call 会绕过这些，模型只看到一句报错。
 */
export const browserAgentInvoke: BrowserToolContext["invoke"] = (contract, payload) => callResult(contract, payload);

type Unwrapped =
  | { ok: true; data: unknown }
  | { ok: false; code: string; details?: unknown; message?: string };

function fail(code: string, extra: { details?: unknown } = {}): BrowserToolOutcome {
  return { kind: "error", source: "builtin", code, ...extra };
}

/**
 * 主进程返回的是 IpcResult 信封，成功数据在 data 里；失败时取出内部码（去掉 browser_agent_ 前缀）、details 与 message。
 * message 与错误码相同说明主进程没给调试信息（IpcError 缺省用错误码充当 message），不重复带上。
 */
function unwrap(result: IpcResult<unknown>): Unwrapped {
  if (result.ok) return { ok: true, data: result.data };
  const { code, message, details } = result.error;
  const internal = code ? code.replace(MAIN_CODE_PREFIX, "") : "command_failed";
  return {
    ok: false,
    code: internal,
    ...(details !== undefined ? { details } : {}),
    ...(message && message !== code && message !== internal ? { message } : {}),
  };
}

/**
 * 主进程的失败 → 内部结果。哪些信息来自网页决定要不要包边界：
 * 遮挡者描述、下拉可选项、弹窗类型与文字是网页内容；页面脚本报错与导航失败原因（command_failed、
 * navigation_failed 的 message）可能含网页文字。命令超时的 details（卡住的命令名与时限）、
 * 调试器挂不上的说明是我们自己产生的，原样交给模型。
 */
function failedCommand(result: Extract<Unwrapped, { ok: false }>): BrowserToolOutcome {
  const fromPage = ["element_occluded", "option_not_found", "dialog_pending"].includes(result.code);
  const pageMessage = ["command_failed", "navigation_failed"].includes(result.code);
  return {
    kind: "error",
    source: "builtin",
    code: result.code,
    ...(result.details !== undefined ? (fromPage ? { pageDetails: result.details } : { details: result.details }) : {}),
    ...(result.message ? (pageMessage ? { pageMessage: result.message } : { message: result.message }) : {}),
  };
}

/**
 * 工具参数 → IPC payload。目标标识由这里补齐，模型看不到也填不了它们。
 * target 里带上审批时的站点 expectedOrigin（有站点的页才有），主进程执行前据此核对页面没跳走。
 */
function ipcPayload(
  tool: BrowserAgentPageTool,
  toolArgs: Record<string, unknown>,
  target: BrowserAgentCommand,
): BrowserAgentCommand {
  switch (tool) {
    case "browser_open":
      return { ...target, action: "open", url: toolArgs.url };
    case "browser_navigate":
      return typeof toolArgs.url === "string"
        ? { ...target, action: "open", url: toolArgs.url }
        : { ...target, action: toolArgs.direction };
    case "browser_reload":
      return { ...target, action: "reload" };
    case "browser_click":
      return {
        ...target,
        ...pointerFields(toolArgs),
        ...(toolArgs.button !== undefined ? { button: toolArgs.button } : {}),
        ...(toolArgs.clickCount !== undefined ? { clickCount: toolArgs.clickCount } : {}),
      };
    case "browser_hover":
      return { ...target, ...pointerFields(toolArgs) };
    case "browser_fill":
      return { ...target, ref: toolArgs.ref, text: toolArgs.text };
    case "browser_type":
      // 编号可省略，省略时主进程输入到当前焦点
      return { ...target, ...(toolArgs.ref !== undefined ? { ref: toolArgs.ref } : {}), text: toolArgs.text };
    case "browser_select":
      return { ...target, ref: toolArgs.ref, value: toolArgs.value };
    case "browser_upload":
      return { ...target, ref: toolArgs.ref, paths: toolArgs.paths };
    case "browser_press":
      return {
        ...target,
        key: toolArgs.key,
        // 修饰键不区分大小写（模型常写成 Shift）：主进程按小写白名单严格校验，这里统一转小写，与 Chrome 一致
        ...(toolArgs.modifiers !== undefined
          ? {
            modifiers: Array.isArray(toolArgs.modifiers)
              ? toolArgs.modifiers.map((item) => (typeof item === "string" ? item.toLowerCase() : item))
              : toolArgs.modifiers,
          }
          : {}),
      };
    case "browser_scroll":
      return {
        ...target,
        ...(toolArgs.deltaX !== undefined ? { deltaX: toolArgs.deltaX } : {}),
        ...(toolArgs.deltaY !== undefined ? { deltaY: toolArgs.deltaY } : {}),
        ...(toolArgs.x !== undefined ? { x: toolArgs.x } : {}),
        ...(toolArgs.y !== undefined ? { y: toolArgs.y } : {}),
      };
    case "browser_drag":
      return { ...target, fromX: toolArgs.fromX, fromY: toolArgs.fromY, toX: toolArgs.toX, toY: toolArgs.toY };
    case "browser_screenshot":
      return {
        ...target,
        ...(toolArgs.fullPage !== undefined ? { fullPage: toolArgs.fullPage } : {}),
        ...(toolArgs.region !== undefined ? { region: toolArgs.region } : {}),
      };
    case "browser_wait":
      return toolArgs.until === "text"
        ? { ...target, until: "text", text: toolArgs.text }
        : { ...target, until: "load" };
    default:
      return { ...target };
  }
}

/** 点击、悬停的落点——编号或坐标原样透传（二选一已在要权限前校验过）。 */
function pointerFields(toolArgs: Record<string, unknown>): Record<string, unknown> {
  return toolArgs.ref !== undefined ? { ref: toolArgs.ref } : { x: toolArgs.x, y: toolArgs.y };
}

/**
 * 新参数的形状校验（编号与坐标二选一、滚动、截图、拖拽、逐字输入的可选编号），要权限之前做。
 * 出问题时返回参数名；内置的内部码统一用 invalid_params（结果层按 invalid_* 并成 browser_invalid_params）。
 */
function invalidActionField(tool: string, toolArgs: Record<string, unknown>): string | null {
  switch (tool) {
    case "browser_click":
    case "browser_hover":
      return invalidPointerField(toolArgs);
    case "browser_scroll":
      return invalidScrollField(toolArgs);
    case "browser_screenshot":
      return invalidScreenshotField(toolArgs);
    case "browser_drag":
      return invalidDragField(toolArgs);
    case "browser_type":
      return invalidOptionalRefField(toolArgs);
    default:
      return null;
  }
}

/** 主进程成功数据 → 内部结果。来自网页的部分交给结果层包边界。 */
function pageResult(
  tool: BrowserAgentPageTool,
  data: unknown,
  target: BrowserTabTarget,
  context: BrowserToolContext,
): BrowserToolOutcome {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  switch (tool) {
    case "browser_snapshot":
      return { kind: "page", source: "snapshot", body: String(record.text ?? "") };
    case "browser_read": {
      // 网址与标题取渲染进程的标签页记录：主进程的读取只交回正文；内置读取不截断，没有截断标记
      const tab = context.listTabs().find((item) => item.id === target.tabId);
      return {
        kind: "page",
        source: "read",
        body: browserReadBody({ url: tab?.url ?? "", title: tab?.title ?? "", text: String(record.text ?? ""), truncated: false }),
      };
    }
    case "browser_screenshot": {
      const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
      if (!dataUrl) return fail("command_failed");
      return screenshotOutcome(dataUrl, record);
    }
    case "browser_navigate":
    case "browser_reload":
      // 到达页面的地址与标题来自网页，整份包边界
      return { kind: "page", source: "navigate", body: JSON.stringify(record) };
    default: {
      const { selected, dialog, ...rest } = record;
      return {
        kind: "ok",
        fields: rest,
        ...(selected !== undefined ? { selected } : {}),
        ...(dialog !== undefined ? { dialog } : {}),
      };
    }
  }
}

/**
 * 维护标签的「上次命令超时」：超时置上，成功清掉，其它失败不动。
 *
 * browser_reload 靠它判断页面是否可能仍卡死，从而跳过普通刷新、直接重建页面进程。
 */
function noteCommandOutcome(tabId: string, outcome: Unwrapped, context: BrowserToolContext): void {
  if (outcome.ok) {
    context.markAgentCommandTimedOut(tabId, false);
  } else if (outcome.code === "command_timeout") {
    context.markAgentCommandTimedOut(tabId, true);
  }
}

/**
 * 重新加载 Agent 标签。
 *
 * 两种情况普通刷新救不回来，改为让宿主移除旧页面进程再新建：上次命令超时（页面可能仍卡死），
 * 以及主进程报页面进程不可用（标签停在错误页，手里只剩旧句柄）。其余情况交给主进程普通刷新。
 * 重建路径拿不到主文档状态码，只返回标签上记录的地址与标题。
 */
async function reloadAgentTab(
  target: BrowserTabTarget,
  context: BrowserToolContext,
  expectedOrigin: string | null,
): Promise<BrowserToolOutcome> {
  const { tabId } = target;

  if (!context.agentCommandTimedOut(tabId)) {
    const reloaded = unwrap(await context.invoke(
      BROWSER_AGENT_PAGE_TOOLS.browser_reload.ipc,
      ipcPayload("browser_reload", {}, { ...target, expectedOrigin }),
    ));
    const processGone = !reloaded.ok && reloaded.code === "guest_unavailable";
    if (!processGone) {
      noteCommandOutcome(tabId, reloaded, context);
      if (!reloaded.ok) return failedCommand(reloaded);
      return pageResult("browser_reload", reloaded.data, target, context);
    }
  }

  const webContentsId = await context.recreateGuest(tabId, target.webContentsId);
  if (webContentsId === null) return fail("tab_unavailable");

  const waited = unwrap(await context.invoke(
    BROWSER_AGENT_PAGE_TOOLS.browser_wait.ipc,
    { tabId, webContentsId, until: "load" },
  ));
  // 等加载到上限不算失败：与普通导航一致，把停下时的状态如实交回
  if (!waited.ok && waited.code !== "wait_timeout") return failedCommand(waited);
  context.markAgentCommandTimedOut(tabId, false);
  const tab = context.listTabs().find((item) => item.id === tabId);
  // 标签上记的标题同样来自网页，与普通刷新一样整份包边界
  return { kind: "page", source: "navigate", body: JSON.stringify({ url: tab?.url ?? "", title: tab?.title ?? "" }) };
}

/** 新开标签页前先校验网址，免得为一个打不开的网址留下一个空白标签页。协议白名单与主进程一致。 */
function isOpenableUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:", "file:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** 上传路径的形状：与主进程同一规则（1～20 个绝对路径），在要权限之前先挡住，卡上不出现坏路径。 */
function isUploadPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= BROWSER_AGENT_MAX_UPLOAD_FILES
    && value.every((path) => typeof path === "string" && path.length > 0 && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)));
}

/**
 * 页面所在站点的访问权限。没有站点的页（about:blank、错误页、本机文件）不问；
 * 用户自己开的页、而且停在用户自己去的站点上视为已同意访问，只免访问、不免上传；其余交给权限入口。
 */
async function pageAccess(
  context: BrowserToolContext,
  tab: BrowserToolTab | undefined,
  origin: string | null,
  url: string,
): Promise<BrowserToolOutcome | null> {
  if (!origin) return null;
  if (tab?.handedOver && normalizeSiteOrigin(context.userSiteOrigin(tab.id)) === origin) return null;
  return permissionRefusal(await context.requestPermission({ kind: "access", origin, url }));
}

/** 本对话里已停在同一地址的内置标签（地址按 `new URL` 规范化后比较；要打开的地址已校验过能解析）。 */
function tabAtSameUrl(tabs: readonly BrowserToolTab[], url: string): BrowserToolTab | undefined {
  const normalized = (value: string) => {
    try {
      return new URL(value).href;
    } catch {
      return null;
    }
  };
  const target = normalized(url);
  return tabs.find((tab) => normalized(tab.url) === target);
}

/**
 * browser_open 要求显示（`visible: true`）：页面打开成功后再显示，加载失败时不把一个错误页推到用户眼前。
 * 结果与 browser_show 一样带 visible 与 pending；不要求显示时不碰右栏，结果里也不带。这些是我们自己产生的信息，
 * 放在边界外的 fields 里。没人看着的一轮宿主不交来 `visible: true`，由宿主在结果里写明没显示。
 */
function shownFields(context: BrowserToolContext, tabId: string, visible: unknown): { fields?: Record<string, unknown> } {
  if (visible !== true) return {};
  const shown = context.showTab(tabId, true);
  return shown ? { fields: { visible: true, pending: shown.pending } } : {};
}

/** browser_navigate 必须恰好给出 url 与 direction 之一；不合格时返回出问题的参数名。 */
function invalidNavigationField(toolArgs: Record<string, unknown>): string | null {
  const hasUrl = toolArgs.url !== undefined;
  const hasDirection = toolArgs.direction !== undefined;
  if (hasUrl === hasDirection) return "direction";
  if (hasUrl) return isOpenableUrl(toolArgs.url) ? null : "url";
  return toolArgs.direction === "back" || toolArgs.direction === "forward" ? null : "direction";
}

/**
 * 在内置浏览器上执行一个工具。统一入口已经确认：工具名是声明过的、tabId 是内置浏览器的编号
 * （browser_open 则是选了内置浏览器）。browser_tabs 由入口合并两边，不到这里。
 */
export async function runBuiltinTool(
  tool: string,
  toolArgs: Record<string, unknown>,
  context: BrowserToolContext,
): Promise<BrowserToolOutcome> {
  // 内置不代点网页弹窗：经调试协议处理后 FtAi 窗口上的原生框关不掉、会锁住整个窗口，
  // 只能由用户自己点。认出是内置编号就报不支持，排在归属、参数、权限检查之前，不发任何命令
  if (tool === "browser_dialog") return fail("action_unsupported");
  // 列、关标签页、显示与打标记都不碰页面，不要权限
  if (tool === "browser_close") {
    const tabId = toolArgs.tabId as string;
    const result = context.closeTab(tabId);
    // 用户的页只能由用户关；不属于本对话的报不存在
    return result === "closed" ? { kind: "ok", fields: { result } } : fail(`tab_${result}`);
  }
  // 参数已由统一入口校验（visible 是布尔、purpose 是声明的取值）
  if (tool === "browser_show") {
    const visible = toolArgs.visible as boolean;
    const shown = context.showTab(toolArgs.tabId as string, visible);
    return shown ? { kind: "ok", fields: { visible, pending: shown.pending } } : fail("tab_not_found");
  }
  if (tool === "browser_keep") {
    return context.keepTab(toolArgs.tabId as string, toolArgs.purpose as BrowserTabKeepPurpose) ? { kind: "ok" } : fail("tab_not_found");
  }

  if (!isBrowserAgentPageTool(tool)) return fail("unknown_tool");
  const { category } = BROWSER_AGENT_PAGE_TOOLS[tool];
  // 各工具的响应形状不同，统一按 unknown 取回，由 pageResult 按工具分别解读
  const ipc: InvokeContract<BrowserAgentCommand, unknown> = BROWSER_AGENT_PAGE_TOOLS[tool].ipc;

  // 新开标签页：按目标站点要权限，拿到了才开标签页（拒绝时不留空白页）。本对话已有标签停在同一地址时复用它，
  // 而不是每次都新开：防重复开标签交给机制，不靠说明要模型先查标签
  if (tool === "browser_open") {
    if (!isOpenableUrl(toolArgs.url)) return fail("invalid_navigation", { details: { field: "url" } });
    if (toolArgs.visible !== undefined && typeof toolArgs.visible !== "boolean") {
      return fail("invalid_params", { details: { field: "visible" } });
    }
    const url = toolArgs.url;
    const existing = tabAtSameUrl(context.listTabs(), url);
    if (existing) {
      // 只交回标签信息、不碰页面，同列标签页一样不要权限；之后读写这个标签照常按页面的站点要权限。
      // 标题与地址来自网页，与新开时一样整份包边界；reused 告诉模型这不是新加载的页
      return {
        kind: "page",
        source: "open",
        body: JSON.stringify({ tabId: existing.id, url: existing.url, title: existing.title, reused: true }),
        ...shownFields(context, existing.id, toolArgs.visible),
      };
    }
    // 本机文件没有站点，不问；localhost 是普通的 http 站点，照常问
    const origin = siteOriginOf(url);
    if (origin) {
      const refused = permissionRefusal(await context.requestPermission({ kind: "access", origin, url }));
      if (refused) return refused;
    }
    // 要显示的标签先说明「等着显示」：页面打开成功、展开右栏之前，画中画不给它卡片（否则会闪一下就被右栏压掉）
    const awaitShow = toolArgs.visible === true;
    const opened = await context.openTab(awaitShow ? { awaitShow: true } : undefined);
    if (!opened) return fail("tab_unavailable");
    context.noteAgentAction(opened.tabId);
    const result = unwrap(await context.invoke(ipc, ipcPayload(tool, toolArgs, opened)));
    noteCommandOutcome(opened.tabId, result, context);
    if (!result.ok) {
      // 没打开成功就不显示，结束等待：标签还在、agent 在操作它，画中画照常给卡片
      if (awaitShow) context.cancelAwaitShow(opened.tabId);
      return failedCommand(result);
    }
    // 到达页面的标题与地址来自网页：整份结果包边界，新标签页编号在边界里照样读得到
    const data = (result.data && typeof result.data === "object" ? result.data : {}) as Record<string, unknown>;
    return {
      kind: "page",
      source: "open",
      body: JSON.stringify({ tabId: opened.tabId, ...data }),
      ...shownFields(context, opened.tabId, toolArgs.visible),
    };
  }
  // 参数校验先于要权限：不能让用户批准一个注定失败的动作
  if (tool === "browser_navigate") {
    const field = invalidNavigationField(toolArgs);
    if (field) return fail("invalid_navigation", { details: { field } });
  }
  if (tool === "browser_upload" && !isUploadPaths(toolArgs.paths)) {
    return fail("invalid_upload", { details: { field: "paths" } });
  }
  const invalidField = invalidActionField(tool, toolArgs);
  if (invalidField) return fail("invalid_params", { details: { field: invalidField } });

  const resolved = await context.resolveTab(toolArgs.tabId as string);
  if (resolved.status === "not_found") return fail("tab_not_found");
  if (resolved.status === "unavailable") return fail("tab_unavailable");
  const target = resolved.target;

  const tab = context.listTabs().find((item) => item.id === target.tabId);
  let sent: BrowserAgentCommand = target;
  if (tool === "browser_navigate" && typeof toolArgs.url === "string") {
    // 按网址跳转：审批的是目标网址的站点，当前页是什么站点不影响；不带 expectedOrigin
    const url = toolArgs.url;
    const origin = siteOriginOf(url);
    if (origin) {
      const refused = permissionRefusal(await context.requestPermission({ kind: "access", origin, url }));
      if (refused) return refused;
    }
  } else if (tool === "browser_navigate") {
    // 前进后退：先查会去到哪一条记录，按那条记录的站点要权限；
    // 站点随命令下发，主进程跳之前再比一次，审批期间历史变了就不跳
    const peeked = unwrap(await context.invoke(browserAgentIpc.historyPeek, { ...target, direction: toolArgs.direction }));
    if (!peeked.ok) return failedCommand(peeked);
    const entry = (peeked.data && typeof peeked.data === "object" ? peeked.data : {}) as Record<string, unknown>;
    const entryUrl = typeof entry.url === "string" ? entry.url : "";
    const origin = siteOriginOf(entryUrl);
    const refused = await pageAccess(context, tab, origin, entryUrl);
    if (refused) return refused;
    // 要去的记录没有站点时带 null：跳之前那条记录必须仍然没有站点
    sent = { ...target, expectedOrigin: origin };
  } else {
    // 页面动作：按页面当前所在的站点要权限（页面自己跳到别的站点后，按新站点问）
    const url = tab?.url ?? "";
    const origin = siteOriginOf(url);
    // 没有站点的页（空白页、本机文件）上传：权限按站点记，这种页面无从审批也无从记授权，
    // 不出卡、不审查、不发命令，直接报不支持并要求停下来问用户
    if (tool === "browser_upload" && !origin) return fail("action_unsupported");
    const refused = await pageAccess(context, tab, origin, url);
    if (refused) return refused;
    // 上传先过访问、再过上传：用户站点只免访问，上传照样要上传权限
    if (tool === "browser_upload" && origin) {
      const uploadRefused = permissionRefusal(await context.requestPermission({
        kind: "upload", origin, url, paths: [...(toolArgs.paths as string[])],
      }));
      if (uploadRefused) return uploadRefused;
    }
    // 没有站点的页带 null：执行时必须仍然没有站点，页面这期间跳到某个站点就不执行
    sent = { ...target, expectedOrigin: origin };
  }

  // 写操作发出前登记：随后 Guest 抛出的 will-navigate 是这次动作的回声（认用户站点时不把它记成用户自己去的站点）
  if (!(BROWSER_READONLY_CATEGORIES as readonly string[]).includes(category)) {
    context.noteAgentAction(target.tabId);
  }

  if (tool === "browser_reload") return reloadAgentTab(target, context, sent.expectedOrigin ?? null);

  const send = (armedSize?: BrowserAgentArmedSize) =>
    context.invoke(ipc, ipcPayload(tool, toolArgs, armedSize ? { ...sent, armed: armedSize } : sent));
  // 截图要求 Guest 落在视口里：它要从合成表面拷画面。别的命令走调试通道，与合成无关——
  // 例外是不可见标签上的坐标动作与区域截图：坐标按视口截图换算，而不可见标签的视口截图是在 armed 落点
  // 截的。当初挪进 armed，是因为 armed（半窗宽、满高）与 parked（上次可见尺寸）视口不同，在 parked 执行会一直报 screenshot_required。
  // 现在两者尺寸相同（都按这个标签上次的侧栏尺寸，没有就 1280×720，窗口放不下时等比缩小），这个理由已不成立；实测不挪时，坐标点击与带落点的滚动
  // 在 parked 也能生效。拖动、悬停、逐字输入还没验证，所以暂时保留这一步，验完再决定删不删。
  // 可见标签本来就在视口里、视口与截图时一致，不必挪；按编号的动作、不带落点的滚动与视口无关，也不挪。
  // 「可见」与常驻层摆放 webview 用同一个判据：有宿主几何并且落点与窗口有交集。设置页打开时主内容整块移出窗口，
  // 标签虽仍是当前标签，落点已不在窗口里，照样要进 armed。常驻层没挂上（查不到落点）时按不可见处理
  const visible = isTabShownInWindow(target.tabId);
  const armed = tool === "browser_screenshot"
    ? toolArgs.region === undefined || !visible
    : isCoordinateAction(tool, toolArgs) && !visible;
  // 落点确实是 armed 的命令带上此刻的落点尺寸：webview 尺寸变了要过一阵才同步到 guest，主进程按它等 guest 到位。
  // 可见标签的截图也经过 withTabArmedForCapture，但落点仍是 visible，不带，主进程就不白等
  const unwrapped = unwrap(armed
    ? await context.withTabArmedForCapture(target.tabId, () => send(armedPlacementSize(target.tabId) ?? undefined))
    : await send());
  noteCommandOutcome(target.tabId, unwrapped, context);
  if (!unwrapped.ok) return failedCommand(unwrapped);
  return pageResult(tool, unwrapped.data, target, context);
}
