/**
 * Chrome 后端（与内置浏览器合成一套 `browser_*` 工具）。
 *
 * 统一入口按标签页编号前缀（`external:`）或 browser_open 的 `browser: "chrome"` 把调用交到这里；
 * 这里只负责 Chrome 自己的流程（按站点要权限、动作层调用），交回统一的内部结果
 * `BrowserToolOutcome`。包边界、翻错误码、附提示与「停下来问用户」都在宿主插件 browser（Rust 宿主） 里做。
 */

import type { BrowserToolOutcome, ChromeToolContext } from "../browser-tool.service.ts";
import { isRecord, type ExternalGroupTab } from "@shared/browser/external/protocol";
// 站点规范化在渲染进程只留一份：与权限名单、内置后端同一套规则
import { siteOriginOf } from "@shared/browser/browser-site-origin";
import {
  BROWSER_AGENT_KEYS, BROWSER_AGENT_MAX_TEXT_LENGTH, BROWSER_AGENT_MAX_UPLOAD_FILES, BROWSER_AGENT_MODIFIERS,
} from "@shared/browser/agent/browser-agent-ipc-params";
import type { IpcErrorPayload } from "@shared/ipc/result";
import { browserReadBody, permissionRefusal, screenshotOutcome } from "./browser-tool-result.ts";
import {
  invalidDragField, invalidOptionalRefField, invalidPointerField, invalidScreenshotField, invalidScrollField,
} from "./browser-tool-params.ts";

/** browser_tabs 合并时 Chrome 这一侧的一条：某浏览器没有的字段不出现（Chrome 没有 active）。 */
export interface ChromeListedTab {
  id: string;
  title: string;
  url: string;
  handedOver: boolean;
  isPopupWindow?: true;
  browser: "chrome";
}

function fail(code: string, extra: { details?: unknown; upgrade?: unknown } = {}): BrowserToolOutcome {
  return { kind: "error", source: "chrome", code, ...extra };
}

/**
 * Chrome 通道上的失败（连接状态、列分组、读取、动作层）→ 内部结果。
 *
 * 来自网页的部分包边界：遮挡者、可选项等 details；对话框的类型与文字（扩展以 params 带回，统一放进 details）；
 * message（可能是导航失败原因、页面脚本报错）。失败结果不出现 params：
 * params 里只有对话框与说明有用，前者进 details，后者在 message 缺省时作为说明。
 * message 与错误码相同说明主进程没给调试信息（IpcError 缺省用错误码充当 message），不重复带上。
 */
function channelFailure(error: Pick<IpcErrorPayload, "code" | "message" | "details" | "params">): BrowserToolOutcome {
  const { code, details } = error;
  // 上传文件不存在：details.path 是本机路径，是我们自己的信息，不当网页内容包边界
  if (code === "file_not_found") return { kind: "error", source: "chrome", code, ...(details !== undefined ? { details } : {}) };
  const params = isRecord(error.params) ? error.params : {};
  const dialog = code === "dialog_pending" && (params.type !== undefined || params.message !== undefined)
    ? { type: params.type, message: params.message }
    : undefined;
  const message = error.message && error.message !== code
    ? error.message
    : typeof params.message === "string" && params.message && dialog === undefined ? params.message : undefined;
  return {
    kind: "error",
    source: "chrome",
    code,
    ...(details !== undefined ? { pageDetails: details } : dialog !== undefined ? { pageDetails: dialog } : {}),
    ...(message ? { pageMessage: message } : {}),
  };
}

/** 按站点要访问权限：目标站点与完整网址交给权限入口，卡片、名单、审查都在那里。 */
async function requestAccess(context: ChromeToolContext, origin: string, url: string): Promise<BrowserToolOutcome | null> {
  return permissionRefusal(await context.requestPermission({ kind: "access", origin, url }));
}

/** Chrome 连接状态不可用 → 内部码（未连接、版本不符附 upgrade、平台不支持）；可用时返回 null。 */
async function connectionProblem(context: ChromeToolContext): Promise<{ code: string; upgrade?: unknown } | null> {
  const status = await context.browser.status();
  if (!status.ok) return { code: status.error.code };
  if (status.data.state === "version_mismatch") return { code: "protocol_version_mismatch", upgrade: status.data.upgrade };
  if (status.data.state !== "connected") return { code: status.data.state === "unsupported" ? "unsupported_platform" : "browser_disconnected" };
  return null;
}

/**
 * browser_tabs 的 Chrome 一侧：本对话分组里的页（含网页弹出的小窗）。
 * 用不了时交回内部码，由入口照列内置、附上 Chrome 不可用的说明。
 */
export async function listChromeTabs(
  context: ChromeToolContext,
): Promise<{ ok: true; tabs: ChromeListedTab[] } | { ok: false; code: string; upgrade?: unknown }> {
  const problem = await connectionProblem(context);
  if (problem) return { ok: false, ...problem };
  const listed = await context.browser.groupList({ conversationId: context.conversationId, title: context.title });
  if (!listed.ok) return { ok: false, code: listed.error.code };
  // 拖入时的站点只告诉模型「是不是用户拖进来的」；标题和地址来自网页，由入口整份包边界
  return {
    ok: true,
    tabs: listed.data.tabs.map(({ id, title, url, handedOverOrigin, isPopupWindow }: ExternalGroupTab) => ({
      id, title, url, handedOver: handedOverOrigin !== null, ...(isPopupWindow ? { isPopupWindow: true as const } : {}), browser: "chrome" as const,
    })),
  };
}

/** 经动作层执行、参数由 planAction 校验的工具。 */
const PLANNED_TOOLS = [
  "browser_snapshot", "browser_screenshot", "browser_scroll", "browser_wait", "browser_reload",
  "browser_click", "browser_hover", "browser_fill", "browser_type", "browser_select", "browser_press", "browser_upload",
  "browser_drag",
] as const;

const REF_PATTERN = /^@?e\d{1,4}$/;
const MODIFIER_NAMES = new Set<string>(BROWSER_AGENT_MODIFIERS);
const KEY_NAMES = new Set<string>(BROWSER_AGENT_KEYS);

type Plan = { ok: true; fields: Record<string, unknown> } | { ok: false; field: string };

/** 上传路径：与动作层同一规则（1～20 个绝对路径）。 */
function isUploadPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= BROWSER_AGENT_MAX_UPLOAD_FILES
    && value.every((path) => typeof path === "string" && path.length > 0 && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)));
}

/**
 * 工具参数 → 动作层参数（kind 是判别字段，因为 browser_dialog 自己有个参数叫 action）。
 * 参数不合格时指出是哪个参数：校验必须在要任何权限之前做，不能让用户批准一个注定失败的动作。
 * 规则与动作层的校验一致（引用格式、点击次数、按键、修饰键、文本长度、滚动量、上传路径……）。
 */
function planAction(tool: string, args: Record<string, unknown>): Plan {
  const text = (value: unknown, { allowEmpty }: { allowEmpty: boolean }): value is string =>
    typeof value === "string" && value.length <= BROWSER_AGENT_MAX_TEXT_LENGTH && (allowEmpty || value.length > 0);
  const ref = typeof args.ref === "string" && REF_PATTERN.test(args.ref) ? args.ref : null;
  const invalid = (field: string): Plan => ({ ok: false, field });
  switch (tool) {
    case "browser_snapshot": return { ok: true, fields: { kind: "snapshot" } };
    case "browser_screenshot": {
      // 可选整页或区域（互斥），原样交给动作层
      const field = invalidScreenshotField(args);
      if (field) return invalid(field);
      return { ok: true, fields: { kind: "screenshot", ...pick(args, ["fullPage", "region"]) } };
    }
    case "browser_reload": return { ok: true, fields: { kind: "reload" } };
    case "browser_scroll": {
      // 横向 / 纵向至少一个，落点可选、成对
      const field = invalidScrollField(args);
      if (field) return invalid(field);
      return { ok: true, fields: { kind: "scroll", ...pick(args, ["deltaX", "deltaY", "x", "y"]) } };
    }
    case "browser_drag": {
      const field = invalidDragField(args);
      if (field) return invalid(field);
      return { ok: true, fields: { kind: "drag", ...pick(args, ["fromX", "fromY", "toX", "toY"]) } };
    }
    case "browser_wait":
      if (args.until === "load") return { ok: true, fields: { kind: "wait", until: "load" } };
      if (args.until !== "text") return invalid("until");
      return text(args.text, { allowEmpty: false }) ? { ok: true, fields: { kind: "wait", until: "text", text: args.text } } : invalid("text");
    case "browser_click": {
      // 编号与坐标二选一
      const field = invalidPointerField(args);
      if (field) return invalid(field);
      if (args.button !== undefined && args.button !== "left" && args.button !== "right") return invalid("button");
      if (args.clickCount !== undefined && args.clickCount !== 1 && args.clickCount !== 2) return invalid("clickCount");
      return { ok: true, fields: { kind: "click", ...pointer(args), ...(args.button !== undefined ? { button: args.button } : {}), ...(args.clickCount !== undefined ? { clickCount: args.clickCount } : {}) } };
    }
    case "browser_hover": {
      const field = invalidPointerField(args);
      return field ? invalid(field) : { ok: true, fields: { kind: "hover", ...pointer(args) } };
    }
    case "browser_fill":
      if (!ref) return invalid("ref");
      return text(args.text, { allowEmpty: true }) ? { ok: true, fields: { kind: "fill", ref, text: args.text } } : invalid("text");
    case "browser_type": {
      // 编号可省略（输入到当前焦点）
      const field = invalidOptionalRefField(args);
      if (field) return invalid(field);
      return text(args.text, { allowEmpty: false })
        ? { ok: true, fields: { kind: "type", ...(ref ? { ref } : {}), text: args.text } }
        : invalid("text");
    }
    case "browser_select":
      if (!ref) return invalid("ref");
      return text(args.value, { allowEmpty: false }) ? { ok: true, fields: { kind: "select", ref, value: args.value } } : invalid("value");
    case "browser_upload":
      if (!ref) return invalid("ref");
      return isUploadPaths(args.paths) ? { ok: true, fields: { kind: "upload", ref, paths: [...args.paths] } } : invalid("paths");
    case "browser_press": {
      if (typeof args.key !== "string" || !KEY_NAMES.has(args.key)) return invalid("key");
      // 修饰键不分大小写（模型常写成 Shift）；原样转发，动作层统一转小写
      if (args.modifiers !== undefined && (!Array.isArray(args.modifiers)
        || args.modifiers.some(item => typeof item !== "string" || !MODIFIER_NAMES.has(item.toLowerCase())))) return invalid("modifiers");
      return { ok: true, fields: { kind: "press", key: args.key, ...(args.modifiers !== undefined ? { modifiers: args.modifiers } : {}) } };
    }
    default: return invalid("arguments");
  }
}

/** 只取给出的字段（没给的不出现），原样交给动作层复核。 */
function pick(args: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => args[field] !== undefined).map((field) => [field, args[field]]));
}

/** 点击、悬停的落点：编号或坐标（二选一已校验过）。 */
function pointer(args: Record<string, unknown>): Record<string, unknown> {
  return args.ref !== undefined ? { ref: args.ref } : { x: args.x, y: args.y };
}

type ActResult = Awaited<ReturnType<ChromeToolContext["browser"]["act"]>>;

/**
 * 动作成功后的结果：取结构整份是网页内容；截图带图片；导航类带到达的地址（整份包边界）；
 * 其余是 status ok 加上动作带回的额外信息（选中项、动作期间弹出的对话框，都包边界）。
 * 网页自己开的新标签页不随结果告诉模型：动作层不带回新页，模型用 browser_tabs 看。
 */
function actSuccess(tool: string, data: unknown): BrowserToolOutcome {
  const record = isRecord(data) ? data : {};
  if (tool === "browser_snapshot") return { kind: "page", source: "snapshot", body: String(record.text ?? "") };
  if (tool === "browser_screenshot") {
    const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
    if (!dataUrl) return fail("command_failed");
    return screenshotOutcome(dataUrl, record);
  }
  if (tool === "browser_reload" || tool === "browser_navigate") return { kind: "page", source: "navigate", body: JSON.stringify(record) };
  const { dialog, selected, ...rest } = record;
  return {
    kind: "ok",
    fields: rest,
    ...(selected !== undefined ? { selected } : {}),
    ...(dialog !== undefined ? { dialog } : {}),
  };
}

function actOutcome(tool: string, result: ActResult): BrowserToolOutcome {
  return result.ok ? actSuccess(tool, result.data) : channelFailure(result.error);
}

/**
 * 在 Chrome 上执行一个工具。统一入口已经确认：工具名是声明过的、tabId 是 Chrome 的编号
 * （browser_open 则是选了 Chrome），而且扩展开关打开。browser_tabs 由入口合并两边，不到这里。
 */
export async function runChromeTool(
  tool: string,
  args: Record<string, unknown>,
  context: ChromeToolContext,
): Promise<BrowserToolOutcome> {
  const { browser } = context;
  const conversation = { conversationId: context.conversationId, title: context.title };

  // 参数校验先于一切副作用（要权限、动作）：不合格时不该已经弹出了站点卡
  if (tool === "browser_open") {
    const url = typeof args.url === "string" ? args.url : "";
    // Chrome 只认 http(s)：权限按站点，file:// 没有站点；扩展默认也无权访问文件网址
    try { if (new URL(url).protocol === "file:") return fail("action_unsupported"); } catch { /* 下面按网址不合法报 */ }
    if (!siteOriginOf(url)) return fail("invalid_params", { details: { field: "url" } });
  }
  if (tool === "browser_navigate") {
    if ((args.url === undefined) === (args.direction === undefined)) return fail("invalid_params", { details: { field: "direction" } });
    if (args.direction !== undefined && args.direction !== "back" && args.direction !== "forward") return fail("invalid_params", { details: { field: "direction" } });
    if (args.url !== undefined && (typeof args.url !== "string" || !siteOriginOf(args.url))) return fail("invalid_params", { details: { field: "url" } });
  }
  if (tool === "browser_dialog") {
    if (args.action !== "accept" && args.action !== "dismiss") return fail("invalid_params", { details: { field: "action" } });
    if (args.text !== undefined && (typeof args.text !== "string" || args.text.length > BROWSER_AGENT_MAX_TEXT_LENGTH)) return fail("invalid_params", { details: { field: "text" } });
  }
  const planned = (PLANNED_TOOLS as readonly string[]).includes(tool) ? planAction(tool, args) : null;
  if (planned && !planned.ok) return fail("invalid_params", { details: { field: planned.field } });

  // 这一轮已经收尾、发过 turn_end，同一轮迟到的调用不再碰扩展——否则会把分组重新挂上 ⏳、
  // 点亮光晕、挂上调试器，而这一轮不会再有 turn_end 来撤。在要权限之前挡，免得为一轮已经结束的动作弹站点卡
  if (context.isTurnEnded()) return fail("turn_stopped");
  // 用户点过 Chrome 横幅上的「取消」、还没亲手发新消息——这个对话的开页、读、截图、动作、关页
  // 一律在 FtAi 侧拒绝，连扩展都不碰（列标签页不经过这里，照常可用）。目标模式自动续的下一轮同样拒绝，
  // 扩展那边「本轮不再重挂」管不到下一轮，所以要在这里挡
  if (context.isControlCancelled()) return fail("debugger_cancelled");

  const problem = await connectionProblem(context);
  if (problem) return fail(problem.code, problem.upgrade !== undefined ? { upgrade: problem.upgrade } : {});

  if (tool === "browser_open") {
    const url = args.url as string;
    const refused = await requestAccess(context, siteOriginOf(url)!, url);
    if (refused) return refused;
    const opened = await browser.openTab({ ...conversation, url });
    if (!opened.ok) return channelFailure(opened.error);
    // 到达页面的地址与标题来自网页，整份包边界
    return { kind: "page", source: "open", body: JSON.stringify(opened.data) };
  }

  const tabId = args.tabId as string;
  const act = (fields: Record<string, unknown>) => browser.act({ ...conversation, tabId, ...fields });
  const listed = await browser.groupList(conversation);
  if (!listed.ok) return channelFailure(listed.error);
  const tab = listed.data.tabs.find(item => item.id === tabId);
  if (!tab) return fail("tab_not_in_group");

  // 列、关标签页不要权限
  if (tool === "browser_close") {
    // 用户拖进来的页永远不替用户关，只移出分组（扩展侧处理，不经调试器）
    if (tab.handedOverOrigin !== null) {
      const released = await browser.closeTab({ ...conversation, tabId });
      return released.ok ? { kind: "ok", fields: { result: released.data.result } } : channelFailure(released.error);
    }
    // FtAi 开的页（含新标签页、小窗页）：走动作层的 Page.close。扩展的 tabs.remove 遇到未保存内容会弹
    // 「离开此网站？」后一直不返回，拖断整条连接；Page.close 遇到时页面保留，对话框交给模型处理
    const result = await act({ kind: "close" });
    if (!result.ok) return channelFailure(result.error);
    const data = isRecord(result.data) ? result.data : {};
    if (data.closed === true) return { kind: "ok", fields: { result: "closed" } };
    return { kind: "notClosed", ...(data.dialog !== undefined ? { dialog: data.dialog } : {}) };
  }
  if (tool === "browser_navigate" && typeof args.url === "string") {
    // 目标站点由 url 决定，当前页是什么站点（甚至读不了）都不影响导航
    const url = args.url;
    const refused = await requestAccess(context, siteOriginOf(url)!, url);
    if (refused) return refused;
    // 按网址导航统一走调试器（Page.navigate），才能接住「离开此网站？」
    return actOutcome("browser_navigate", await act({ kind: "navigate", url }));
  }
  const expectedOrigin = siteOriginOf(tab.url);
  if (!expectedOrigin) return fail("page_not_readable");

  /**
   * 访问权限：按页面实际站点（或前进后退要去的站点）核对，覆盖页面自己跳转 / 重定向。
   * 用户亲手拖进来、而且还在拖进来时的站点：视为已同意访问，只对这一个标签页有效、不写进名单（规则不变）。
   */
  const accessFor = async (origin: string, url: string): Promise<BrowserToolOutcome | null> => (
    tab.handedOverOrigin === origin ? null : await requestAccess(context, origin, url)
  );

  if (tool === "browser_read") {
    // 审批时冻结站点：扩展读取前后都会核对，防止把放行 A 偷换成读取 B
    const refused = await accessFor(expectedOrigin, tab.url);
    if (refused) return refused;
    const read = await browser.readTab({ ...conversation, tabId, expectedOrigin });
    if (!read.ok) return channelFailure(read.error);
    return { kind: "page", source: "read", body: browserReadBody(read.data) };
  }

  // 前进后退：不会进入新站点的说法不成立（历史里可能有别的站点），按要跳去的那条记录的站点核对
  if (tool === "browser_navigate") {
    const direction = args.direction as "back" | "forward";
    const peek = await act({ kind: "history_peek", direction });
    if (!peek.ok) return channelFailure(peek.error);
    const target = isRecord(peek.data) && typeof peek.data.url === "string" ? peek.data.url : "";
    const origin = siteOriginOf(target);
    // 非网页的历史记录（空白页等）没有站点可审批
    if (origin) {
      const refused = await accessFor(origin, target);
      if (refused) return refused;
    }
    // 跳到审批的那一条记录：带上 history_peek 查到的 entryId，审批期间历史变了也不会跳到别的记录
    const entryId = isRecord(peek.data) && typeof peek.data.entryId === "number" ? peek.data.entryId : undefined;
    return actOutcome("browser_navigate", await act({ kind: direction, ...(entryId !== undefined ? { entryId } : {}) }));
  }

  if (tool === "browser_dialog") {
    const dialogAction = args.action as "accept" | "dismiss";
    const text = typeof args.text === "string" && args.text ? { text: args.text } : {};
    // accept 与其他页面动作一样按页面站点要访问权限，不预查弹窗类型、不弹离开卡与确定卡；
    // 「离开此网站？」点确定会丢掉未保存内容，由提示词里的确认策略让模型先在对话里问用户。
    // dismiss 不核对：取消 / 留下总是更保守的那一边
    if (dialogAction === "accept") {
      const refused = await accessFor(expectedOrigin, tab.url);
      if (refused) return refused;
    }
    return actOutcome("browser_dialog", await act({ kind: "dialog", dialogAction, ...(dialogAction === "accept" ? text : {}) }));
  }

  if (!planned?.ok) return fail("invalid_params", { details: { field: "arguments" } });
  // 作用于页面内容的工具：先过访问权限；上传另要上传权限（先访问、后上传），卡上列出这次的文件
  const refused = await accessFor(expectedOrigin, tab.url);
  if (refused) return refused;
  if (tool === "browser_upload") {
    const uploadRefused = permissionRefusal(await context.requestPermission({
      kind: "upload", origin: expectedOrigin, url: tab.url, paths: planned.fields.paths as string[],
    }));
    if (uploadRefused) return uploadRefused;
  }
  // 把审批 / 核对时确认的站点随动作下发：动作层执行前再读一次页面实际站点，对不上就不执行（页面可能在审批等待期间自己跳了站）
  return actOutcome(tool, await act({ ...planned.fields, expectedOrigin }));
}
