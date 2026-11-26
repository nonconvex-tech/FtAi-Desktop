import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

/** macOS 红绿灯真实几何，均为相对窗口左上角的逻辑像素。 */
export interface TrafficLightGeometry {
  /** 按钮垂直中心距窗口顶部 */
  centerY: number;
  /** 最右侧按钮右缘距窗口左缘 */
  trailingX: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

/** 原生外观主题；null 表示交还系统跟随。 */
export type NativeWindowTheme = "light" | "dark" | null;

/**
 * 主窗口的生命周期控制、几何度量与外观同步。
 * 所有请求都作用于主窗口；主窗口不存在或已销毁时静默返回默认值。
 */
export const windowIpc = {
  minimize: defineInvoke("window:minimize"),
  toggleMaximize: defineInvoke("window:toggle-maximize"),
  /** 关窗会被 WindowManager 拦截成「收进托盘」；真正退出走 appIpc.quit。 */
  close: defineInvoke("window:close"),
  /** 唤起主窗口到前台：从最小化恢复、从隐藏显示，再聚焦。 */
  show: defineInvoke("window:show"),
  isMaximized: defineInvoke<void, boolean>("window:is-maximized"),
  isFullscreen: defineInvoke<void, boolean>("window:is-fullscreen"),
  isFocused: defineInvoke<void, boolean>("window:is-focused"),
  setSize: defineInvoke<WindowSize>("window:set-size"),
  setMinimumSize: defineInvoke<WindowSize>("window:set-min-size"),
  /** 撑到至少这么宽（按屏幕工作区钳制）；grow 决定往哪边长。返回是否达标，未达标由调用方降级。 */
  ensureMinWidth: defineInvoke<{ width: number; grow?: "left" | "right" }, boolean>("window:ensure-min-width"),
  getSize: defineInvoke<void, WindowSize>("window:get-size"),
  setTheme: defineInvoke<{ theme: NativeWindowTheme }>("window:set-theme"),
  /** 非 macOS 平台为 null。 */
  getTrafficLightGeometry: defineInvoke<void, TrafficLightGeometry | null>("window:get-traffic-light-geometry"),

  focusChanged: defineEvent<boolean>("window:focus-changed"),
  resized: defineEvent("window:resized"),
  maximizedChanged: defineEvent<boolean>("window:maximized-changed"),
} as const satisfies IpcContractGroup;
