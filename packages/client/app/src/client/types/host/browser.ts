// 由 Rust 宿主 ftai-plugin-browser 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-browser --test typescript

/**
 * 宿主经 `serve` 流推给界面的一帧。
 */
export type BrowserServeFrame = { "type": "ready" } | { "type": "call", callId: string, sessionId: string, turn: number, tool: BrowserToolName, arguments: { [key in string]: JsonValue }, } | { "type": "cancel", callId: string, } | { "type": "turnEnd", sessionId: string, turn: number, completed: boolean, };

/**
 * 模型能调的浏览器工具：取值就是 browser.json 声明的工具名（tests/typescript.rs 核对）。`browser_dialog` 只有 Chrome 支持，
 * Chrome 扩展开放时（[`AVAILABILITY_KEY`]）才声明。
 */
export type BrowserToolName = "browser_open" | "browser_navigate" | "browser_reload" | "browser_snapshot" | "browser_read" | "browser_screenshot" | "browser_click" | "browser_hover" | "browser_fill" | "browser_type" | "browser_select" | "browser_upload" | "browser_press" | "browser_scroll" | "browser_drag" | "browser_wait" | "browser_tabs" | "browser_close" | "browser_show" | "browser_keep" | "browser_dialog";

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

/**
 * 界面执行一次调用后经 `complete` 交回的结果。只有结构，没有给模型的话：错误码翻译、提示、不可信边界都由这里加。
 */
export type BrowserToolOutcome = { "kind": "ok", fields?: { [key in string]: JsonValue } | null, selected?: JsonValue, dialog?: JsonValue, } | { "kind": "page", source: BrowserContentSource, body: string, fields?: { [key in string]: JsonValue } | null, } | { "kind": "tabs", tabs: Array<JsonValue>, chromeUnavailable?: BrowserChromeUnavailable | null, } | { "kind": "image", dataUrl: string, width?: JsonValue, height?: JsonValue, scale?: JsonValue, shot?: string | null, truncated?: boolean | null, pageWidth?: number | null, pageHeight?: number | null, } | { "kind": "declined", decision: BrowserDeclineDecision, } | { "kind": "reviewDenied", reason: string, } | { "kind": "notClosed", dialog?: JsonValue, } | { "kind": "error" } & BrowserToolError;

/**
 * browser_tabs 里 Chrome 用不了的原因。
 */
export type BrowserChromeUnavailable = { 
/**
 * 内部码（按 Chrome 的对照表翻译）。
 */
code: string, 
/**
 * 协议版本不符时该升级哪一方。
 */
upgrade?: JsonValue, };

/**
 * 包进不可信边界的页面内容来自哪里（只帮模型知道这块数据的来源，不参与防逃逸）。
 */
export type BrowserContentSource = "read" | "snapshot" | "tabs" | "open" | "navigate" | "dialog" | "page-text";

/**
 * 用户在卡片上的决定：拒绝，或卡片被撤回（停止、超时以外的撤销）。
 */
export type BrowserDeclineDecision = "decline" | "cancel";

/**
 * 执行失败。
 */
export type BrowserToolError = { source: BrowserToolErrorSource, 
/**
 * 内部码（按 source 对应的对照表翻译）。
 */
code: string, 
/**
 * 我们自己产生的结构化信息（参数名、超时的命令……），原样交给模型。
 */
details?: JsonValue, 
/**
 * 来自网页的结构化信息（遮挡者、可选项、弹窗类型与文字），包进边界。
 */
pageDetails?: JsonValue, 
/**
 * 我们自己产生的说明。
 */
message?: string | null, 
/**
 * 可能含网页文字的说明（页面脚本报错、导航失败原因……），包进边界。
 */
pageMessage?: string | null, 
/**
 * 协议版本不符时该升级哪一方。
 */
upgrade?: JsonValue, };

/**
 * 错误从哪一层来，决定按哪张对照表翻译：
 * - builtin：内置主进程、传输层与内置后端的码（去掉 `browser_agent_` 前缀）；
 * - chrome：扩展协议码、Chrome 动作层的码，以及 Chrome 后端在工具层判定的码；
 * - tool：统一入口自己判定的码（认不出的编号、未知工具、选浏览器参数不对），已经是新码去掉前缀的写法。
 */
export type BrowserToolErrorSource = "builtin" | "chrome" | "tool";

/**
 * 界面执行时发现需要的权限（经 `requestPermission` 交来）。
 */
export type BrowserPermissionAsk = { kind: BrowserPermissionKind, 
/**
 * http(s) 的 origin；判定前先规范化，认不出的直接拒绝。
 */
origin: string, 
/**
 * 完整网址，卡片与审查都用它。
 */
url: string, browser: BrowserKind, 
/**
 * 上传时这次的文件路径。
 */
paths?: Array<string> | null, };

/**
 * 内置浏览器与 Chrome：`browser_open` 的 `browser` 参数取这两个值，其余工具按标签页编号前缀分派。
 */
export type BrowserKind = "builtin" | "chrome";

/**
 * 浏览器要的权限：访问站点，或往站点上传本机文件。
 */
export type BrowserPermissionKind = "access" | "upload";

/**
 * 一次判定的结果，原样答复界面的 `requestPermission`。
 */
export type BrowserPermissionResult = { "result": "allowed" } | { "result": "declined", decision: BrowserDeclineDecision, } | { "result": "reviewDenied", reason: string, };

/**
 * 卡片选项的授权范围：只放行这一次（仅上传卡）/ 本对话内 / 总是允许。界面在应答审批之前经 `chooseGrant` 交来。
 */
export type BrowserPermissionGrant = "once" | "session" | "always";

/**
 * 设置页「网站权限」的一行：「总是允许」的一个站点允许了哪几类（`listSitePermissions` 的返回）。
 */
export type BrowserSitePermission = { origin: string, access: boolean, upload: boolean, };
