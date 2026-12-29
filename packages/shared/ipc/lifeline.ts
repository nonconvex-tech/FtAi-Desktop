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
  | { kind: "safeMode"; disabled: readonly SafeModeFeature[] }
  /** 工作区的页面没能加载，或加载之后崩溃。 */
  | { kind: "pageFailed"; detail: string }
  | { kind: "pageCrashed" }
  /** 工作区没有响应：盖在它上面问用户，不替用户切走。 */
  | { kind: "unresponsive" }
  /** 用户从菜单打开的「更新与诊断」。 */
  | { kind: "tools" };

export type LifelineUpdate =
  | { state: "idle" | "checking" | "latest" | "installing" }
  | { state: "available" | "ready"; version: string }
  | { state: "downloading"; percent: number }
  | { state: "failed" };

export interface LifelineState {
  locale: "zh-CN" | "en-US";
  platform: string;
  /** 当前应用版本。 */
  version: string;
  scene: LifelineScene;
  update: LifelineUpdate;
  /** 正在写诊断包。 */
  exporting: boolean;
}

export type LifelineAction =
  | "retry"
  | "takeOver"
  | "restartApp"
  | "quit"
  | "reloadPage"
  | "keepWaiting"
  | "openTools"
  | "startNormally"
  /** 回到工作区。 */
  | "dismiss"
  | "checkUpdate"
  | "downloadUpdate"
  | "installUpdate"
  | "exportDiagnostics"
  | "minimizeWindow"
  | "closeWindow";

/**
 * 生命线页（apps/electron/lifeline）：引擎与工作区之外独立的一页，启动不起来、界面崩溃时也能更新应用、导出诊断。
 * `state`、`act` 只接受生命线页自己的调用。
 */
export const lifelineIpc = {
  state: defineInvoke<void, LifelineState>("ftai_lifeline_state"),
  act: defineInvoke<LifelineAction, void>("ftai_lifeline_act"),
  changed: defineEvent<LifelineState>("lifeline:changed"),
} as const satisfies IpcContractGroup;
