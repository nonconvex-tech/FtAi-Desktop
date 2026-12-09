export type WatchlistSliceVariant = "baseline" | "refined"

export type WatchlistSliceSceneId =
  | "primary-split"
  | "detail"
  | "market"
  | "mini-and-card"

export const WATCHLIST_SLICE_SCENES: {
  id: WatchlistSliceSceneId
  label: string
}[] = [
  { id: "primary-split", label: "主分栏看盘" },
  { id: "detail", label: "个股详情与盘口" },
  { id: "market", label: "市场热力与指数" },
  { id: "mini-and-card", label: "小窗盯盘 · 对话行情卡" },
]
