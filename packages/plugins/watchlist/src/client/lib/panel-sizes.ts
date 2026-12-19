// 底栏与右区分别保存占可用高度、宽度的比例。市场标签与自选的「行情分栏」是两个独立布局。
const bottomPanels = ["list", "multi-column"] as const;
const splitPanels = ["primary-split", "market-split", "detail", "market"] as const;
export type BottomPanelKey = (typeof bottomPanels)[number];
export type SplitPanelKey = (typeof splitPanels)[number];
export type PanelKey = BottomPanelKey | SplitPanelKey;
export type PanelSizes = Partial<Record<PanelKey, number>>;

export function validPanelSize(key: PanelKey, value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
  // 旧版底栏存整数像素，保留原高度，用户再次调整时改存比例。
  return value < 1 || ((key === "list" || key === "multi-column") && Number.isSafeInteger(value));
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
