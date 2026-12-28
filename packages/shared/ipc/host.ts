import { defineInvoke, type IpcContractGroup } from "./contract";

/**
 * 宿主相关的两个调用。页面挂在主进程提供的固定来源（`ftai-app://app`）上，只接受来自主窗口顶层的调用。
 * `booted`、`bootFailed`、`bootDegraded` 由 preload 以 `window.desktopBoot` 交给页面的启动壳（packages/client/shell），渲染进程的业务代码不用。
 */
export const hostIpc = {
  /** 界面插件都启动了，页面交给了应用。 */
  booted: defineInvoke<void, void>("ftai_host_booted"),
  /** 页面没能启动，载荷是错误说明。 */
  bootFailed: defineInvoke<string, void>("ftai_host_boot_failed"),
  /** 应用照常，少了几个没能加载的一方插件，载荷是错误说明。只用来上报。 */
  bootDegraded: defineInvoke<string, void>("ftai_host_boot_degraded"),
  /**
   * Rust 宿主协议的 WebSocket 地址（带一次性鉴权参数），未就绪时等到就绪。渲染进程里对接 Rust 宿主的服务实现（services/rust/）
   * 经它取地址。
   */
  rustEndpoint: defineInvoke<void, string>("ftai_rust_host_endpoint"),
  /** 引擎是不是以安全模式启动的（只启用了基本功能）。 */
  safeMode: defineInvoke<void, boolean>("ftai_host_safe_mode"),
  /** 打开安全模式的说明：停用了哪些功能、怎样恢复正常启动。 */
  showSafeMode: defineInvoke<void, void>("ftai_host_show_safe_mode"),
} as const satisfies IpcContractGroup;
