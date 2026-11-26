import { defineInvoke, type IpcContractGroup } from "./contract";

/** 运行时登录门禁策略：决定欢迎页是否提供免登录（BYOK）入口。 */
export interface AppAuthPolicy {
  allowSkipLogin: boolean;
}

/** 应用级元信息与生命周期。 */
export const appIpc = {
  getVersion: defineInvoke<void, string>("app:get-version"),
  /** 本机安装标识：灰度分桶的输入，也用作两个进程共用的 Sentry user id。 */
  getDeviceId: defineInvoke<void, string>("app:get-device-id"),
  /** 用户主目录：界面把路径缩写成 `~`、解析链接里的 `~/`。 */
  getHomeDirectory: defineInvoke<void, string>("app:get-home-directory"),
  /** 登录门禁策略：合并构建期默认值与本次启动环境变量，渲染进程据此决定是否展示「跳过登录」。 */
  getAuthPolicy: defineInvoke<void, AppAuthPolicy>("app:get-auth-policy"),
  /** 真正退出整个应用（含托盘与宿主），不是关闭窗口收进托盘。 */
  quit: defineInvoke("app:quit"),
  /** 退出后重新启动整个应用，与退出走同一条停机流程。 */
  relaunch: defineInvoke("app:relaunch"),
} as const satisfies IpcContractGroup;
