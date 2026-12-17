// 底栏存像素高度，左右分栏存右区占可用宽度的比例。市场标签与自选的「行情分栏」是两个独立布局。
const bottomPanels = ["list", "multi-column"] as const;
const splitPanels = ["primary-split", "market-split", "detail", "market"] as const;
export type BottomPanelKey = (typeof bottomPanels)[number];
export type SplitPanelKey = (typeof splitPanels)[number];
export type PanelKey = BottomPanelKey | SplitPanelKey;
export type PanelSizes = Partial<Record<PanelKey, number>>;

export function validPanelSize(key: PanelKey, value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
  return key === "list" || key === "multi-column" ? Number.isSafeInteger(value) : value < 1;
}

/** 尺寸逐项恢复。窗口能显示的范围由布局层计算，不能用当前窗口的上限覆盖用户在大窗口的选择。 */
export function parsePanelSizes(raw: string | null): PanelSizes {
  if (!raw) return {};
  try {
    const saved = JSON.parse(raw) as Record<string, unknown> | null;
    const sizes: PanelSizes = {};
    for (const key of [...bottomPanels, ...splitPanels]) {
      const value = saved?.[key];
      if (validPanelSize(key, value)) sizes[key] = value;
    }
    return sizes;
  } catch {
    return {};
  }
}
