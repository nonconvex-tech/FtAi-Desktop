/**
 * Agent 浏览器工具在界面一侧的执行：宿主经 browser-tool-bridge 推来调用，调用方为每次调用备好两个
 * 后端的上下文（标签页按对话归属、权限问宿主），交给 {@link BrowserToolService.run} 执行，再把结构化结果经 bridge 交回。
 *
 * 取消：执行不可中断，命令发到主进程或扩展后跑完为止。宿主取消这次调用（bridge 的 `onCancel`）或重新连上
 * （`onReset`）之后，调用方不再交回这次的结果。
 *
 * 分工：
 * - 这里保证：按标签页编号分派；预期失败都以 `kind: "error"` 的结果交回，不抛异常；命令超时记到标签上，必要时经上下文的
 *   `recreateGuest` 重建 Guest；Chrome 处于「已取消」或这一轮已收尾时，除列标签页外直接拒绝、不调扩展；权限一律经上下文的
 *   `requestPermission` 问宿主。
 * - 调用方负责：实现两个上下文（标签页等到挂上页面、关闭与重建、截图时留进视口、显示给用户与打「留下」标记）；作废旧调用的
 *   结果；轮末（bridge 的 `onTurnEnd`）收尾：这一轮正常做完时关掉用过、没显示给用户、没标留下的 Agent 标签，释放其余
 *   被用过的标签与调试连接，没做完时与重新连上时只释放、不关；只给这一轮真正向扩展发过请求的会话发 Chrome 的 `turnEnd`。
 */
import type { BrowserContentSource, BrowserDeclineDecision, BrowserToolErrorSource, BrowserToolName } from "@/types/host/browser";
import type { BrowserTabKeepPurpose } from "@/lib/browser/agent/browser-tab-lease";
import type { BrowserAgentCommand } from "@shared/ipc/browser-agent";
import type { InvokeContract } from "@shared/ipc/contract";
import type { IpcResult } from "@shared/ipc/result";
import type { BrowserPermissionAsk, BrowserPermissionResult } from "@/types/browser-permission";
import type { BrowserExternalService } from "./browser-external.service";

export type { BrowserToolErrorSource, BrowserToolName };

/**
 * 两个后端交回的统一结果。只有结构，没有给模型的话：包不可信边界、把内部错误码翻成模型看到的 `browser_*` 码、附提示与
 * 「停下来问用户」，都由宿主插件 browser 在收到结果后做。形状与插件的边界类型
 * `@/types/host/browser` 的 BrowserToolOutcome 一致：这里的值来自主进程与扩展的 IPC，类型写作 unknown，
 * 交给宿主时由 browser-tool-bridge.service 按线上类型交出。
 */
export type BrowserToolOutcome =
  /** 动作成功。selected、dialog 来自网页，由宿主各自包进边界；其余字段原样进 JSON。 */
  | { kind: "ok"; fields?: Record<string, unknown>; selected?: unknown; dialog?: unknown }
  /**
   * 成功且整份结果都来自网页（读取、取结构、打开与导航后的页面信息）：整体包进边界。
   * fields 是我们自己产生的字段（如开标签时要求显示的 pending），宿主放在边界外另起一段。
   */
  | { kind: "page"; source: BrowserContentSource; body: string; fields?: Record<string, unknown> }
  /** 两种浏览器的标签页列表；Chrome 用不了时带上内部码与该升级哪一方。 */
  | { kind: "tabs"; tabs: unknown[]; chromeUnavailable?: { code: string; upgrade?: unknown } }
  /**
   * 截图。shot 是视口 / 整页 / 区域（给模型的结果里叫 kind），整页带整页 CSS 尺寸，
   * 内置整页被窗口限制没截全时带 truncated。
   */
  | {
    kind: "image"; dataUrl: string; width: unknown; height: unknown; scale: unknown;
    shot?: string; truncated?: true; pageWidth?: number; pageHeight?: number;
  }
  /** 用户拒绝了权限：作为正常结果返回，模型要知道是人拒绝的才会换思路而不是原样重试。 */
  | { kind: "declined"; decision: BrowserDeclineDecision }
  /** 「替我审批」模式下被自动审查拒绝（含超时、未配置审批模型、审查失败），reason 是审查给的理由。 */
  | { kind: "reviewDenied"; reason: string }
  /** Chrome 关页被「离开此网站？」拦下：页面保留，带上拦下它的弹窗。 */
  | { kind: "notClosed"; dialog?: unknown }
  | {
    kind: "error";
    source: BrowserToolErrorSource;
    /** 内部码（宿主按 source 对应的对照表翻译）。 */
    code: string;
    /** 我们自己产生的结构化信息（参数名、超时的命令……），原样交给模型。 */
    details?: unknown;
    /** 来自网页的结构化信息（遮挡者、可选项、弹窗类型与文字），包进边界。 */
    pageDetails?: unknown;
    /** 我们自己产生的说明。 */
    message?: string;
    /** 可能含网页文字的说明（页面脚本报错、导航失败原因……），包进边界。 */
    pageMessage?: string;
    /** 协议版本不符时该升级哪一方。 */
    upgrade?: unknown;
  };

/** 模型看到的内置标签页（browser_tabs 合并时每条再加 browser: "builtin"）。 */
export interface BrowserToolTab {
  id: string;
  title: string;
  url: string;
  /** 用户自己开的页：能读、能操作，但 agent 不能关。 */
  handedOver: boolean;
  /**
   * 此刻正显示给用户：落点可见并且与窗口有交集（与画中画的 shownTabs 同一判据）。标签条上的当前标签不一定在显示——
   * 右栏可能收着，agent 开的标签也不会切成当前标签。
   */
  shown: boolean;
}

/** 要求显示的结果：用户停在别的对话时不马上展开，等切回这个对话再显示（pending）。 */
export interface BrowserTabShowResult {
  pending: boolean;
}

export type BrowserTabTarget = { tabId: string; webContentsId: number };

export type BrowserTabResolution =
  | { status: "ok"; target: BrowserTabTarget }
  /** 不存在、已关闭，或不属于本对话（不区分，不透露别的对话）。 */
  | { status: "not_found" }
  /** 属于本对话，但页面在等待窗口内没挂上。 */
  | { status: "unavailable" };

/** 内置浏览器后端的上下文：由调用方按这次调用所属的对话与轮次实现。 */
export interface BrowserToolContext {
  /** 本对话（右栏与下方面板）的全部浏览器标签页，含用户自己开的。 */
  listTabs(): readonly BrowserToolTab[];
  /** 找本对话里的标签页并等它挂上页面；找到即记为本轮在用。 */
  resolveTab(tabId: string): Promise<BrowserTabResolution>;
  /**
   * 在本对话里新开一个 agent 标签页并等它挂上；挂不上返回 null。
   * `awaitShow`：这个标签开出来是要显示给用户的（`browser_open` 带 `visible: true`）。显示之前画中画不给它卡片，
   * 免得右栏展开前卡片闪一下；之后由 `showTab` 或 `cancelAwaitShow` 结束等待。返回 null 时等待已经撤掉。
   */
  openTab(options?: { awaitShow?: boolean }): Promise<BrowserTabTarget | null>;
  /** 结束 `awaitShow` 的等待而不显示（页面没打开成功时）：画中画照常给这个标签卡片。 */
  cancelAwaitShow(tabId: string): void;
  /** 关闭本对话里的标签页：只有 agent 自己开的能关。 */
  closeTab(tabId: string): "closed" | "not_found" | "not_closable";
  /**
   * 把本对话的标签显示给用户（右栏展开并切到它）或收起（右栏正显示它时收起，否则什么都不变），并记为本轮用过。
   * 不属于本对话（或这次调用已作废）时返回 null。能不能显示（子 agent、侧聊、无人值守、Chrome 标签）由宿主先判定。
   */
  showTab(tabId: string, visible: boolean): BrowserTabShowResult | null;
  /**
   * 给本对话的标签打「留下」标记（这一轮，最后一次为准）。只对 agent 自己开的标签起作用：用户的标签轮末本来就不关，
   * 照常算成功。不属于本对话（或这次调用已作废）时返回 false。
   */
  keepTab(tabId: string, purpose: BrowserTabKeepPurpose): boolean;
  /** Agent 即将对标签做写操作：随后到达宿主的 will-navigate 是回声，不算用户发起的跳转（影响用户站点的判定）。 */
  noteAgentAction(tabId: string): void;
  /**
   * 要站点访问或上传权限（由宿主判定）；浏览器与这次调用由上下文自己填。
   */
  requestPermission(input: BrowserPermissionAsk): Promise<BrowserPermissionResult>;
  /** 内置用户页的「用户站点」，停在这个站点上读写不问；agent 开的页、没有用户站点时为 null。 */
  userSiteOrigin(tabId: string): string | null;
  /**
   * 发一条 Agent 命令，失败以 `{ ok: false, error }` 信封交回而不是抛出：错误码、details 与
   * message 要原样交给模型，超时还要记到标签上，失败即抛异常的调用会把这些吞掉。生产环境用 {@link BrowserToolService.invoke}。
   */
  invoke<Res>(contract: InvokeContract<BrowserAgentCommand, Res>, payload: BrowserAgentCommand): Promise<IpcResult<Res>>;
  /**
   * 截图前把标签临时留进视口（用户看不见），run 结束后立刻复位。
   *
   * 画面拷贝要从 Guest 的合成表面取，而 Chromium 只为落在视口内的 Guest 维护这张表面；
   * 标签被移出视口保活期间发起拷贝，请求会一直挂着，把整轮对话拖死。
   */
  withTabArmedForCapture<T>(tabId: string, run: () => Promise<T>): Promise<T>;
  /** 这个标签上 Agent 的上一条命令是否超时。 */
  agentCommandTimedOut(tabId: string): boolean;
  markAgentCommandTimedOut(tabId: string, timedOut: boolean): void;
  /**
   * 请求重建标签的 Guest，并等一个与旧句柄不同的新句柄挂上。
   * 超过挂载等待仍没挂上时返回 null。
   */
  recreateGuest(tabId: string, staleWebContentsId: number): Promise<number | null>;
}

/**
 * Chrome 后端的上下文：操作都落在本对话在 Chrome 里的分组上。
 *
 * 与内置浏览器同一套权限规则——只按站点要「访问」权限（打开、按地址导航、前进后退按目标站点；
 * 作用于页面内容的工具按页面当前实际站点），上传另要「上传」权限；没有写操作卡、离开卡、弹窗确定卡。
 * 用户拖进分组、而且还在拖进来时站点的页面视为已同意访问，只对这一个标签页有效、不写进名单。
 */
export interface ChromeToolContext {
  /** 对话 ID 与标题：扩展用前者找到分组、用后者命名分组 */
  conversationId: string;
  title: string;
  /** 调用方据此记下这一轮是否真正向扩展发过请求（只查连接状态不算），轮末只给发过的会话收尾。 */
  browser: Pick<BrowserExternalService, "status" | "groupList" | "openTab" | "readTab" | "closeTab" | "act" | "turnEnd">;
  /** 要站点访问或上传权限（由宿主判定）；浏览器与这次调用由上下文自己填。 */
  requestPermission(input: BrowserPermissionAsk): Promise<BrowserPermissionResult>;
  /**
   * 这个对话是不是处于 Chrome「已取消」（用户点过调试横幅上的「取消」、还没亲手发新消息）。
   * 是的话除列标签页以外的 Chrome 操作在 FtAi 侧直接拒绝，一个扩展请求都不发。
   * 没有所属对话的场景由上下文自己返回 false。
   */
  isControlCancelled(): boolean;
  /**
   * 这次调用所属的那一轮是不是已经收尾、发过 turn_end（迟到的调用）。
   * 是的话除列标签页以外的 Chrome 操作在 FtAi 侧直接拒绝（turn_stopped），不调扩展。
   */
  isTurnEnded(): boolean;
}

/** 两个后端的上下文。扩展开关关闭时 chrome 为 null。 */
export interface BrowserToolBackends {
  builtin: BrowserToolContext;
  chrome: ChromeToolContext | null;
}

export interface BrowserToolService {
  /**
   * 执行一次调用：按标签页编号前缀分派，browser_open 看 browser 参数（不填用内置）。认不出的编号、扩展开关关闭时的 Chrome
   * 编号报 tab_not_found；选浏览器的参数认不出、或开关关闭时选了 Chrome，报参数不合法，不自作主张换成内置。
   */
  run(tool: BrowserToolName, args: Record<string, unknown>, backends: BrowserToolBackends): Promise<BrowserToolOutcome>;
  /** 生产环境的 {@link BrowserToolContext.invoke}：以信封模式发给主进程。 */
  invoke: BrowserToolContext["invoke"];
}
