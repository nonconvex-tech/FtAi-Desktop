import { windowIpc, type NativeWindowTheme, type TrafficLightGeometry, type WindowSize } from "@shared/ipc/window";
import { call, callResult, subscribe, type UnlistenFn } from "@/lib/ipc";

export type { NativeWindowTheme, TrafficLightGeometry, WindowSize } from "@shared/ipc/window";

/** 主窗口标题栏控制行与标题栏回退几何。 */
export const MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT = 28;
export const MAIN_WINDOW_TITLEBAR_BUTTON_TOP = 8;
export const MAIN_WINDOW_TITLEBAR_BOTTOM_PADDING = 8;
export const MAIN_WINDOW_TITLEBAR_HEIGHT =
  MAIN_WINDOW_TITLEBAR_BUTTON_TOP +
  MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT +
  MAIN_WINDOW_TITLEBAR_BOTTOM_PADDING;

/** 登录等独立视图复用的透明标题栏基准。 */
export const WINDOW_TITLEBAR_HEIGHT = 32;
export const WINDOW_TITLEBAR_BUTTON_TOP = 8;
export const WINDOW_TITLEBAR_BUTTON_LEFT = 90;

/**
 * 让所有 28px 标题栏控件复用红绿灯的运行时中心线。
 *
 * 全屏隐藏红绿灯或读取失败时使用 8px 回退值，保持浏览器预览与非 macOS 平台稳定。
 */
export function resolveMainWindowTitlebarControlTop(
  geometry: TrafficLightGeometry | null,
  chromeHidden: boolean,
): number {
  if (chromeHidden || !geometry || !Number.isFinite(geometry.centerY)) {
    return MAIN_WINDOW_TITLEBAR_BUTTON_TOP;
  }
  return Math.round(
    geometry.centerY - MAIN_WINDOW_TITLEBAR_CONTROL_HEIGHT / 2,
  );
}

/**
 * 主窗口的原生装饰、生命周期控制与几何度量。
 * 除红绿灯几何外都直接沿用 call 的抛错语义，失败如何降级由调用方决定。
 */
export const windowChromeService = {
  /**
   * 红绿灯垂直度量随打包所用 macOS SDK 版本变化，顶栏按钮定位需要运行时读回真实值。
   * 读取失败返回 null，调用方回退到写死常量。
   */
  async getTrafficLightGeometry(): Promise<TrafficLightGeometry | null> {
    const res = await callResult(windowIpc.getTrafficLightGeometry);
    return res.ok ? res.data : null;
  },
  minimize(): Promise<void> {
    return call(windowIpc.minimize);
  },
  toggleMaximize(): Promise<void> {
    return call(windowIpc.toggleMaximize);
  },
  /** 关窗会被主进程拦截成「收进托盘」；真正退出应用走 appService.quit。 */
  close(): Promise<void> {
    return call(windowIpc.close);
  },
  /** 唤起主窗口到前台（从最小化恢复、从托盘显示并聚焦）。 */
  show(): Promise<void> {
    return call(windowIpc.show);
  },
  isMaximized(): Promise<boolean> {
    return call(windowIpc.isMaximized);
  },
  isFullscreen(): Promise<boolean> {
    return call(windowIpc.isFullscreen);
  },
  isFocused(): Promise<boolean> {
    return call(windowIpc.isFocused);
  },
  getSize(): Promise<WindowSize> {
    return call(windowIpc.getSize);
  },
  setSize(size: WindowSize): Promise<void> {
    return call(windowIpc.setSize, size);
  },
  setMinimumSize(size: WindowSize): Promise<void> {
    return call(windowIpc.setMinimumSize, size);
  },
  /** 把窗口撑到至少这么宽（按屏幕工作区钳制）；返回是否达标，未达标由调用方降级。 */
  ensureMinWidth(width: number, grow?: "left" | "right"): Promise<boolean> {
    return call(windowIpc.ensureMinWidth, { width, grow });
  },
  /** 同步原生外观；null 表示交还系统跟随。 */
  setNativeTheme(theme: NativeWindowTheme): Promise<void> {
    return call(windowIpc.setTheme, { theme });
  },
  onFocusChanged(handler: (focused: boolean) => void): UnlistenFn {
    return subscribe(windowIpc.focusChanged, handler);
  },
  onResized(handler: () => void): UnlistenFn {
    return subscribe(windowIpc.resized, handler);
  },
  onMaximizedChanged(handler: (maximized: boolean) => void): UnlistenFn {
    return subscribe(windowIpc.maximizedChanged, handler);
  },
};
