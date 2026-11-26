/**
 * 底部 dock 高度的纯计算：上下限推导、钳制与键盘步进。
 * 与 DOM/CSS 读取解耦，调用方负责量尺寸和读 token，这里只做算术。
 */

export interface DockHeightBounds {
  min: number;
  max: number;
}

export interface DockHeightBoundsInput {
  /** dock 所在工作区的高度（量不到时由调用方回退到窗口高度）。 */
  workspaceHeight: number;
  /** CSS 配置的面板最小高度。 */
  configuredMin: number;
  /** 聊天区必须保留的最小高度。 */
  chatMin: number;
  /** 面板最多占工作区的比例，越界值会被钳到 [0, 1]。 */
  maxRatio: number;
}

/**
 * 小窗口无法同时满足面板下限与聊天区下限时，优先保证面板仍可操作：
 * max 永远不低于 min，而 min 又不会超过工作区本身，所以面板绝不会越出工作区。
 */
export function resolveDockHeightBounds(input: DockHeightBoundsInput): DockHeightBounds {
  const maxRatio = Math.min(1, Math.max(0, input.maxRatio));
  const min = Math.min(input.configuredMin, input.workspaceHeight);
  const max = Math.max(
    min,
    Math.min(input.workspaceHeight * maxRatio, input.workspaceHeight - input.chatMin),
  );
  return { min, max };
}

/** 拖拽、键盘与工作区缩放都走这一条钳制，上报给宿主的高度总是整数像素。 */
export function clampDockHeight(height: number, bounds: DockHeightBounds): number {
  return Math.round(Math.min(bounds.max, Math.max(bounds.min, height)));
}

/**
 * 分隔条键盘操作的目标高度：方向键按步长增减，Home/End 直达下限/上限；
 * 其余按键返回 undefined，调用方不得阻止默认行为（Tab 等仍要能离开把手）。
 */
export function resolveDockHeightForKey(
  key: string,
  currentHeight: number,
  step: number,
  bounds: DockHeightBounds,
): number | undefined {
  switch (key) {
    case "ArrowUp":
      return currentHeight + step;
    case "ArrowDown":
      return currentHeight - step;
    case "Home":
      return bounds.min;
    case "End":
      return bounds.max;
    default:
      return undefined;
  }
}
