import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

/** 安全模式下停用的一项功能的名称。 */
export interface SafeModeFeature {
  zhCN: string;
  enUS: string;
}

/** 生命线页此刻显示什么。`detail` 是可以展开看的技术细节。 */
export type LifelineScene =
  /** 启动比平时慢。 */
  | { kind: "starting" }
  /** 等升级之前留在后台的旧服务退出。 */
  | { kind: "waiting" }
  /** 旧服务一直没退出。 */
  | { kind: "busy"; detail: string }
  /** 另一份安装在用这台电脑上的数据。 */
  | { kind: "occupied"; installation: string }
  /** 引擎中途退出，正在重启。 */
  | { kind: "restarting"; detail: string }
  /** 引擎启动不起来，不再自动重试。 */
  | { kind: "engineFailed"; detail: string }
  /** 应用在运行中被换成了另一版。 */
  | { kind: "outdated" }
  /** `chosen`：用户自己选的，不是连续启动失败换过来的。 */
  | { kind: "safeMode"; disabled: readonly SafeModeFeature[]; chosen: boolean }
  /** 工作区的页面没能加载，或加载之后崩溃。 */
  | { kind: "pageFailed"; detail: string }
  /** `engineRunning`：此刻引擎在不在运行；崩溃时它也可能正在重启。 */
  | { kind: "pageCrashed"; engineRunning: boolean }
  /** 工作区没有响应：盖在它上面问用户，不替用户切走。 */
  | { kind: "unresponsive" }
  /** 用户从菜单、登录页或上面任何一页右上角打开的「更新与反馈」，盖过上面所有的。 */
  | { kind: "tools" }
  /** 用户在写反馈，从「更新与反馈」进来，盖过它。 */
  | { kind: "feedback" };

/** 更新没有完成的原因。`storage` 是空间够、但写不进去；`unknown` 是其余的，说不清。 */
export type LifelineUpdateFailure = "offline" | "tls" | "server" | "diskFull" | "storage" | "untrusted" | "unknown";

export type LifelineUpdate =
  | { state: "idle" | "checking" | "latest" | "installing" }
  | { state: "available" | "ready"; version: string }
  | { state: "downloading"; percent: number }
  /** `detail` 是可以展开看的技术细节，已去掉个人信息。 */
  | { state: "failed"; reason: LifelineUpdateFailure; detail: string };

/** 用户写的反馈。发送失败时原样留在页面上。 */
export interface LifelineFeedbackDraft {
  content: string;
  /** 不留时是空串。 */
  email: string;
  /** 附上诊断日志。 */
  diagnostics: boolean;
}

/** 没有发出去的原因。`failed` 是其余的，说不清是网络还是服务器。 */
export type LifelineFeedbackFailure =
  | { reason: "offline" | "closed" | "content" | "email" | "failed" }
  | { reason: "tooMany"; retryAfterMinutes: number };

export type LifelineFeedback =
  | { state: "editing" | "sending" }
  | { state: "sent"; reference: string }
  | ({ state: "failed" } & LifelineFeedbackFailure);

export interface LifelineState {
  locale: "zh-CN" | "en-US";
  platform: string;
  /** 当前应用版本。 */
  version: string;
  scene: LifelineScene;
  /** 窗口此刻是不是最大化：自绘的窗口按钮据此显示最大化或还原。 */
  maximized: boolean;
  /** 引擎以安全模式启动，直到用户选择恢复正常启动。 */
  safeMode: boolean;
  update: LifelineUpdate;
  /** 正在写诊断包。 */
  exporting: boolean;
  feedback: LifelineFeedback;
}

export type LifelineAction =
  | "retry"
  | "takeOver"
  | "restartApp"
  | "quit"
  | "reloadPage"
  | "keepWaiting"
  | "openTools"
  /** 回到打开「更新与反馈」之前的那一页，或工作区。 */
  | "closeTools"
  /** 停用插件与扩展功能重新启动引擎：界面一加载就卡死、反复崩溃时，用户进不了设置去停用插件。 */
  | "startSafely"
  | "startNormally"
  /** 看过安全模式的说明了，进入工作区。 */
  | "enterSafeMode"
  | "checkUpdate"
  | "downloadUpdate"
  | "installUpdate"
  | "exportDiagnostics"
  | "openFeedback"
  | "closeFeedback"
  /** 不等结果了；服务器可能已经收到，再发同样的内容仍是同一条。 */
  | "cancelFeedback"
  /** 在文件管理器里给用户看会随反馈发出的诊断日志。 */
  | "previewDiagnostics"
  | "minimizeWindow"
  | "toggleMaximizeWindow"
  | "closeWindow";

/**
 * 生命线页（apps/electron/lifeline）：引擎与工作区之外独立的一页，启动不起来、界面崩溃时也能更新应用、导出诊断、不登录提交反馈。
 * 除 `changed` 外都只接受生命线页自己的调用。
 */
export const lifelineIpc = {
  state: defineInvoke<void, LifelineState>("ftai_lifeline_state"),
  act: defineInvoke<LifelineAction, void>("ftai_lifeline_act"),
  /** 结果经 `changed` 给。 */
  sendFeedback: defineInvoke<LifelineFeedbackDraft, void>("ftai_lifeline_send_feedback"),
  /** 发不出去时把反馈连同诊断日志存成文件。 */
  saveFeedback: defineInvoke<LifelineFeedbackDraft, void>("ftai_lifeline_save_feedback"),
  changed: defineEvent<LifelineState>("lifeline:changed"),
} as const satisfies IpcContractGroup;
