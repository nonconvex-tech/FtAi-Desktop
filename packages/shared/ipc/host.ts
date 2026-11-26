import { defineInvoke, type IpcContractGroup } from "./contract";

/**
 * 宿主相关的两个调用。页面挂在主进程提供的固定来源（`ftai-app://app`）上，只接受来自主窗口顶层的调用。
 * `bootFailed` 由 preload 以 `window.desktopBoot` 交给页面的启动壳（packages/client/shell），渲染进程的业务代码不用。
 */
export const hostIpc = {
  /** 页面的启动壳没能启动全部界面插件，载荷是错误说明。 */
  bootFailed: defineInvoke<string, void>("ftai_host_boot_failed"),
  /**
   * Rust 宿主协议的 WebSocket 地址（带一次性鉴权参数），未就绪时等到就绪。渲染进程里对接 Rust 宿主的服务实现（services/rust/）
   * 经它取地址。
   */
  rustEndpoint: defineInvoke<void, string>("ftai_rust_host_endpoint"),
} as const satisfies IpcContractGroup;
