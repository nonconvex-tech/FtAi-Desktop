import {
  AppBridge,
  PostMessageTransport,
  type McpUiAppCapabilities,
  type McpUiDownloadFileRequest,
  type McpUiHostContext,
  type McpUiMessageRequest,
  type McpUiResourceCsp,
  type McpUiToolResultNotification,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { JsonValue, McpAppResource, McpAppToolResult } from "@/types/host/mcp";

/**
 * inline 状态下 App 可请求的最大高度。inline 嵌在聊天流中，放宽到 1440px 以容纳较完整的图表与复合卡片，
 * 同时避免单个 App 把消息流无限撑长；需要更大画布时由 App 请求 fullscreen。
 */
export const MCP_APP_MAX_HEIGHT = 1440;
export const MCP_APP_MAX_ACTIVE = 10;

/** 握手与 userAgent 共用的宿主标识，版本取构建注入的应用版本。 */
const MCP_APP_HOST_INFO = { name: "FtAi Desktop", version: __APP_VERSION__ };

/** 内置可视化核心插件（`ftai-plugin-visualize`）在 MCP App 链路上的固定标识。 */
export const VISUALIZE_MCP_SERVER = "ftai_visualize";
export const SHOW_WIDGET_TOOL_NAME = "show_widget";
export const READ_GUIDE_TOOL_NAME = "visualize_read_guide";
export const VISUALIZE_RESOURCE_URI = "ui://ftai-visualize/widget.html";

export function isVisualizeMcpTool(server: string, tool: string): boolean {
  return server === VISUALIZE_MCP_SERVER && tool === SHOW_WIDGET_TOOL_NAME;
}

/**
 * 用户是否刚在这个 iframe 里点击或按键。内置可视化的代码由模型生成，加载、休眠唤醒、重开会话时脚本都会重跑，
 * 代用户发消息只认这种操作，挡住加载时自动发出的消息。
 * 子帧里的用户激活会传给全部祖先帧，所以宿主页面此刻带瞬时激活；焦点落在这个 iframe 上，才说明激活来自它，
 * 而不是用户刚点了侧栏等别处、恰好这时画布加载。
 */
export function frameHasUserActivation(frame: HTMLIFrameElement | undefined): boolean {
  if (frame === undefined) return false;
  const doc = frame.ownerDocument;
  return doc.defaultView?.navigator.userActivation?.isActive === true && doc.activeElement === frame;
}

export type McpAppDisplayMode = "inline" | "fullscreen";

/** Host 支持的显示模式。规范中的 `pip` 需要独立的浮窗容器，暂未实现。 */
export const MCP_APP_AVAILABLE_DISPLAY_MODES: McpAppDisplayMode[] = ["inline", "fullscreen"];

/**
 * App 是否自行接管显示模式切换。
 * 以 `ui/initialize` 里 App 声明的 `availableDisplayModes` 为准：声明了 fullscreen 即视为
 * App 自带切换控件，宿主不再叠加自己的全屏按钮，避免两套入口并存。这是与我们的 App
 * 开发约定配套的判断，不扫描资源 HTML 猜测。
 */
export function mcpAppControlsDisplayMode(capabilities: McpUiAppCapabilities | undefined): boolean {
  return capabilities?.availableDisplayModes?.includes("fullscreen") === true;
}

export interface McpAppHostRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * View 的位置状态。iframe 的 DOM 节点全程不移动，仅由本状态推导 CSS——
 * reparent 会导致 iframe 重新加载，App 内部状态随之丢失。
 */
export interface McpAppPlacement {
  displayMode: McpAppDisplayMode;
  /** 仅 inline 有意义：fullscreen 时 iframe 已在侧栏，聊天流内的折叠只是标题行表现。 */
  collapsed: boolean;
  /** fullscreen 且侧栏标签可见时的宿主几何；标签被切走或侧栏收起时为 null。 */
  hostRect: McpAppHostRect | null;
  /** inline 展开时 App 请求的高度。 */
  inlineHeight: number;
  /** offscreen 保活期间沿用的最后有效尺寸，避免尺寸归零触发重排。 */
  lastSize: { width: number; height: number };
}

/**
 * 推导 iframe 的定位样式。
 *
 * frame 永远留在聊天滚动上下文中；inline 用 absolute 填充锚点，fullscreen 才用
 * fixed 对齐侧栏宿主。这样 inline 滚动由浏览器原生完成，模式切换只改定位方式。
 */
export function mcpAppSurfaceStyle(placement: McpAppPlacement): Record<string, string> {
  const visible = placement.displayMode === "fullscreen"
    ? placement.hostRect !== null
    : !placement.collapsed;

  if (!visible) {
    // 移出可视区保活，而不是销毁。尺寸保持稳定，归零会让 iframe 重排。
    return {
      position: "fixed",
      left: "-200vw",
      top: "0px",
      width: `${placement.lastSize.width}px`,
      height: `${placement.lastSize.height}px`,
      pointerEvents: "none",
    };
  }

  if (placement.displayMode === "fullscreen" && placement.hostRect) {
    const { left, top, width, height } = placement.hostRect;
    return {
      position: "fixed",
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    };
  }

  // inline frame 与锚点共享同一个占位容器，滚动无需 JS 追踪。
  return {
    position: "absolute",
    left: "0px",
    top: "0px",
    width: "100%",
    height: `${placement.inlineHeight}px`,
  };
}

/** 容器尺寸取整并保证至少 1px；零尺寸会让 App 按空布局重排。 */
function clampDimension(value: number): number {
  return Math.max(1, Math.round(value));
}

/** 推导 Host Context 的 containerDimensions：App 应按尺寸布局，而非按 displayMode 猜测。 */
export function mcpAppContainerDimensions(
  placement: McpAppPlacement,
  inlineWidth: number,
): NonNullable<McpUiHostContext["containerDimensions"]> {
  if (placement.displayMode === "fullscreen") {
    // 隐藏期间没有宿主几何，沿用最后有效尺寸；上报零尺寸会让 App 按空布局重排。
    const size = placement.hostRect ?? placement.lastSize;
    return { width: clampDimension(size.width), height: clampDimension(size.height) };
  }
  return {
    width: clampDimension(inlineWidth),
    maxHeight: MCP_APP_MAX_HEIGHT,
  };
}
export const MCP_APP_LIFECYCLE_TIMEOUT_MS = 10_000;
export const MCP_APP_INITIALIZATION_TIMEOUT_MS = 30_000;

const activeAppInstances = new Set<string>();

export function acquireMcpAppSlot(instanceId: string): boolean {
  if (activeAppInstances.has(instanceId)) return true;
  if (activeAppInstances.size >= MCP_APP_MAX_ACTIVE) return false;
  activeAppInstances.add(instanceId);
  return true;
}

export function releaseMcpAppSlot(instanceId: string): void {
  activeAppInstances.delete(instanceId);
}

export function mcpAppActiveCount(): number {
  return activeAppInstances.size;
}

/** file:// 主 Renderer 的 postMessage origin 是 opaque `null`，开发态则保留 http origin。 */
export function currentMcpAppHostOrigin(): string {
  return window.location.protocol === "file:" ? "null" : window.location.origin;
}

export function toMcpUiResourceCsp(
  resource: McpAppResource,
): McpUiResourceCsp {
  return {
    connectDomains: resource.csp.connectDomains,
    resourceDomains: resource.csp.resourceDomains,
    frameDomains: resource.csp.frameDomains,
    baseUriDomains: resource.csp.baseUriDomains,
  };
}

export function toMcpUiToolResult(
  result: McpAppToolResult,
): McpUiToolResultNotification["params"] {
  // 结果的字段与 CallToolResult 一一对应，只需转成纯 JSON 快照
  return toMcpAppJsonPayload(result) as McpUiToolResultNotification["params"];
}

/**
 * MCP Tool 参数与结果本来就是 JSON 契约，在 Host 边界生成纯 JSON 快照，
 * postMessage 的 structured clone 不受调用方对象形态（Proxy、类实例等）影响，最可预测。
 */
export function toMcpAppJsonPayload<T>(value: T): T {
  if (value === undefined) return value;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("mcp_app_payload_serialization_failed");
  return JSON.parse(serialized) as T;
}

export function buildMcpAppHostContext(input: {
  toolCallId: string;
  toolName: string;
  theme: "light" | "dark";
  locale: string;
  width: number;
  height?: number;
  displayMode?: McpAppDisplayMode;
}): McpUiHostContext {
  return {
    toolInfo: {
      id: input.toolCallId,
      tool: {
        name: input.toolName,
        inputSchema: { type: "object" },
      },
    },
    theme: input.theme,
    displayMode: input.displayMode ?? "inline",
    availableDisplayModes: MCP_APP_AVAILABLE_DISPLAY_MODES,
    containerDimensions: input.height === undefined
      ? {
          width: clampDimension(input.width),
          maxHeight: MCP_APP_MAX_HEIGHT,
        }
      : {
          width: clampDimension(input.width),
          height: clampDimension(input.height),
        },
    locale: input.locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: `${MCP_APP_HOST_INFO.name}/${MCP_APP_HOST_INFO.version}`,
    platform: "desktop",
    deviceCapabilities: {
      touch: navigator.maxTouchPoints > 0,
      hover: window.matchMedia("(hover: hover)").matches,
    },
  };
}

/** App 发往对话的消息内容块；宿主只受理 text 一种模态。 */
export type McpAppMessageContent = McpUiMessageRequest["params"]["content"];
/** App 请求下载的条目：内嵌资源或需要宿主代取的链接。 */
export type McpAppDownloadContents = McpUiDownloadFileRequest["params"]["contents"];
export type McpAppDownloadItem = McpAppDownloadContents[number];

/**
 * 把 `ui/message` 的内容块折叠成一段用户输入。
 * 宿主在 `message` 能力里只声明 text，其他模态一律忽略；没有任何文本时返回 null，
 * 由调用方回 isError，而不是往对话里塞一条空消息。
 */
export function mcpAppMessageText(content: McpAppMessageContent): string | null {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const text = block.text.trim();
    if (text) parts.push(text);
  }
  return parts.length ? parts.join("\n\n") : null;
}

/**
 * `ui/open-link` 只放行 http(s)。App 内容不可信，file:、javascript:、自定义协议等
 * 交给系统打开都可能触发本机程序，宿主一律拒绝并回 isError。
 */
export function mcpAppOpenableUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

/**
 * 从下载条目推导保存对话框的默认文件名。
 * 优先 ResourceLink 的 name，其次取 uri 最后一段；App 给的名字不可信，只保留 basename
 * 并去掉控制字符，防止借文件名逃出用户选择的目录。
 */
export function mcpAppDownloadFileName(item: McpAppDownloadItem): string {
  const candidates = item.type === "resource_link"
    ? [item.name, item.uri]
    : [item.resource.uri];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    let path = candidate;
    try {
      path = decodeURIComponent(new URL(candidate).pathname);
    } catch {
      // 非 URL 形式（如裸文件名）直接按路径处理。
    }
    const base = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
    const name = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
    if (name && name !== "." && name !== "..") return name;
  }
  return "download";
}

/** `ui/open-link` / `ui/message` / `ui/download-file` 的宿主实现；缺省即不声明对应能力。 */
export interface McpAppHostActions {
  /** 把文本作为用户消息发进 App 所属会话；返回 false 表示会话忙或不存在。 */
  sendMessage?: (text: string) => Promise<boolean>;
  /** 打开已通过校验的 http(s) 链接（内置浏览器或系统浏览器由宿主决定）；失败抛错。 */
  openLink?: (url: string) => Promise<void>;
  /** 逐项保存到用户选择的位置；用户取消或写入失败返回 false。 */
  downloadFile?: (contents: McpAppDownloadContents) => Promise<boolean>;
}

export interface McpAppToolCallDeps {
  /** 握手完成且未 teardown 时才允许转发。SDK 对握手前调用只警告不拦截。 */
  isReady: () => boolean;
  /**
   * 交给宿主插件调用。服务器由宿主从这次工具调用的 `tool/result.meta` 取定、绑在调用方的闭包里，
   * App 的消息里没有也改不了它；插件只放行开放给 App 的工具。
   */
  callAppTool: (tool: string, args: Record<string, JsonValue>) => Promise<McpAppToolResult>;
}

/**
 * 把 App 的 `tools/call` 转发到宿主插件。
 * 只取 App 的 name 与 arguments，`params._meta` 一律丢弃，避免 App 影响发往 Server 的元数据。
 */
export function createMcpAppToolCallHandler(
  deps: McpAppToolCallDeps,
): (params: { name: string; arguments?: Record<string, unknown> }) => Promise<
  McpUiToolResultNotification["params"]
> {
  return async (params) => {
    if (!deps.isReady()) {
      throw new Error("mcp_app_tool_call_rejected: not_initialized");
    }
    // arguments 经 postMessage 结构化克隆而来，必然是纯 JSON；SDK 侧类型为 Record<string, unknown>，只是标注差异。
    const result = await deps.callAppTool(params.name, (params.arguments ?? {}) as Record<string, JsonValue>);
    return toMcpUiToolResult(result);
  };
}

export function createMcpAppBridge(input: {
  resource: McpAppResource;
  hostContext: McpUiHostContext;
  onSizeChange: (height: number) => void;
  onRequestTeardown: () => void;
  /** 省略时 Host 不声明 serverTools，App 的 tools/call 会被 SDK 判为 Method not found。 */
  toolCall?: McpAppToolCallDeps;
  /** 返回实际生效的模式；规范允许 Host 返回与请求不同的结果（如不支持 pip 时回当前模式）。 */
  onRequestDisplayMode?: (requested: string) => McpAppDisplayMode;
  actions?: McpAppHostActions;
}): AppBridge {
  const actions = input.actions ?? {};
  const csp = toMcpUiResourceCsp(input.resource);
  const bridge = new AppBridge(
    null,
    MCP_APP_HOST_INFO,
    {
      sandbox: { csp },
      // 只在真正接线了转发器时才声明，避免 App 依据能力声明发起注定失败的调用。
      ...(input.toolCall ? { serverTools: {} } : {}),
      ...(actions.sendMessage ? { message: { text: {} } } : {}),
      ...(actions.openLink ? { openLinks: {} } : {}),
      ...(actions.downloadFile ? { downloadFile: {} } : {}),
    },
    { hostContext: input.hostContext },
  );

  if (input.toolCall) {
    // AppBridge 以 null client 构造，SDK 要求宿主自行注册 tools/call 处理器，
    // 否则 Protocol 基类会以 -32601 Method not found 回绝 App 的调用。
    bridge.oncalltool = createMcpAppToolCallHandler(input.toolCall);
  }

  // 以下三个 handler 与 oncalltool 同理：未注册时 SDK 直接回 -32601。
  // 宿主侧失败一律折叠成 isError 回给 App，不把内部错误文本暴露到不可信的 iframe。
  const { sendMessage, openLink, downloadFile } = actions;
  if (sendMessage) {
    bridge.onmessage = async ({ content }) => {
      const text = mcpAppMessageText(content);
      if (!text) return { isError: true };
      const accepted = await sendMessage(text).catch(() => false);
      return accepted ? {} : { isError: true };
    };
  }
  if (openLink) {
    bridge.onopenlink = async ({ url }) => {
      const target = mcpAppOpenableUrl(url);
      if (!target) return { isError: true };
      const opened = await openLink(target).then(() => true, () => false);
      return opened ? {} : { isError: true };
    };
  }
  if (downloadFile) {
    bridge.ondownloadfile = async ({ contents }) => {
      if (!contents.length) return { isError: true };
      const saved = await downloadFile(contents).catch(() => false);
      return saved ? {} : { isError: true };
    };
  }

  const requestDisplayMode = input.onRequestDisplayMode;
  if (requestDisplayMode) {
    // SDK 默认实现只回当前模式，等同于「不支持切换」；必须自行接管才能真正生效。
    bridge.onrequestdisplaymode = async ({ mode }) => ({ mode: requestDisplayMode(mode) });
  }

  bridge.addEventListener("sizechange", ({ height }) => {
    if (typeof height !== "number" || !Number.isFinite(height)) return;
    input.onSizeChange(Math.min(MCP_APP_MAX_HEIGHT, Math.max(1, Math.ceil(height))));
  });
  bridge.addEventListener("requestteardown", input.onRequestTeardown);
  return bridge;
}

export async function connectMcpAppBridge(
  bridge: AppBridge,
  iframe: HTMLIFrameElement,
): Promise<void> {
  const target = iframe.contentWindow;
  if (!target) throw new Error("MCP App sandbox window is unavailable");
  // target 与 source 必须是同一个 WindowProxy，SDK Transport 才会拒绝其他 App 注入消息。
  await bridge.connect(new PostMessageTransport(target, target));
}

export function withMcpAppTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return withMcpAppTimeoutMs(promise, label, MCP_APP_LIFECYCLE_TIMEOUT_MS);
}

export function withMcpAppTimeoutMs<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error(`${label} timed out`));
    }, timeoutMs);
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
}
