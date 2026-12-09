import type { WatchlistItem } from '../services/watchlist-api.ts'
import type { WatchlistDetailColorRule, WatchlistValueFormat } from '../lib/watchlist-format.ts'

export interface ColumnGeometry {
  id: string
  width: number
  min: number
  max: number
  fixed: boolean
}

export type WatchlistDetailKey = keyof Omit<
  WatchlistItem,
  'board' | 'change_rate' | 'close' | 'name' | 'pinned' | 'symbol' | 'type' | 'ts_nanos'
>
export type WatchlistDetailColumn = {
  key: WatchlistDetailKey
  labelKey: string
  format: WatchlistValueFormat
  /** row-change 用当日涨跌方向，value-change 用自身正负，prev-close 与昨收比较。 */
  colorRule?: WatchlistDetailColorRule
  /** 初始宽度；未手调时按内容在上限内自动扩展。 */
  width: number
  /** 涨跌幅类列：列表悬停时整列按幅度分档铺底色（见 getWatchlistHeatClass）。 */
  heat?: true
}

/** 列表 detail 列与详情标签页「行情数据」板块共用同一份字段标签、格式与着色规则，避免两处漂移。 */
export const watchlistDetailColumns: readonly WatchlistDetailColumn[] = [
  { key: 'change', labelKey: 'columns.changeAmount', format: 'number', colorRule: 'value-change', width: 70 },
  { key: 'prev_close', labelKey: 'columns.previousClose', format: 'number', width: 70 },
  { key: 'open', labelKey: 'columns.open', format: 'number', colorRule: 'prev-close', width: 70 },
  { key: 'high', labelKey: 'columns.high', format: 'number', colorRule: 'prev-close', width: 70 },
  { key: 'low', labelKey: 'columns.low', format: 'number', colorRule: 'prev-close', width: 70 },
  { key: 'avg', labelKey: 'columns.average', format: 'number', colorRule: 'prev-close', width: 70 },
  { key: 'amplitude', labelKey: 'columns.amplitude', format: 'percent', width: 70 },
  // 涨跌停价相对昨收着色，与最高 / 最低一致：涨停恒红、跌停恒绿，不随当日涨跌翻转。
  { key: 'limit_up', labelKey: 'columns.limitUp', format: 'number', colorRule: 'prev-close', width: 70 },
  { key: 'limit_down', labelKey: 'columns.limitDown', format: 'number', colorRule: 'prev-close', width: 70 },
  // 列表接口返回股数；与图表领域模型一致，展示统一换算为手。
  { key: 'volume', labelKey: 'columns.volume', format: 'lots', width: 70 },
  { key: 'turnover', labelKey: 'columns.turnover', format: 'compact', width: 70 },
  { key: 'turnover_rate', labelKey: 'columns.turnoverRate', format: 'percent', width: 70 },
  // 服务端委比为 −1～1 的小数（如 −0.055），与换手率同为百分比编码。
  { key: 'bid_ask_ratio', labelKey: 'columns.bidAskRatio', format: 'percent', colorRule: 'value-change', width: 70 },
  { key: 'change_rate_day5', labelKey: 'columns.day5', format: 'percent', colorRule: 'value-change', width: 70, heat: true },
  { key: 'change_rate_day10', labelKey: 'columns.day10', format: 'percent', colorRule: 'value-change', width: 70, heat: true },
  { key: 'change_rate_day20', labelKey: 'columns.day20', format: 'percent', colorRule: 'value-change', width: 70, heat: true },
  { key: 'change_rate_day60', labelKey: 'columns.day60', format: 'percent', colorRule: 'value-change', width: 70, heat: true },
  { key: 'change_rate_ytd', labelKey: 'columns.ytd', format: 'percent', colorRule: 'value-change', width: 70, heat: true },
  { key: 'bvps', labelKey: 'columns.bvps', format: 'number', width: 70 },
  { key: 'eps_ttm', labelKey: 'columns.epsTtm', format: 'number', width: 70 },
  { key: 'pe_ttm', labelKey: 'columns.peTtm', format: 'number', width: 70 },
  { key: 'pb', labelKey: 'columns.pb', format: 'number', width: 70 },
  { key: 'ps_ttm', labelKey: 'columns.psTtm', format: 'number', width: 70 },
  { key: 'roe_ttm', labelKey: 'columns.roeTtm', format: 'percent', width: 70 },
  { key: 'market_cap', labelKey: 'columns.marketCap', format: 'compact', width: 70 },
  { key: 'float_a_market_cap', labelKey: 'columns.floatMarketCap', format: 'compact', width: 70 },
  { key: 'shares', labelKey: 'columns.shares', format: 'compact', width: 70 },
  { key: 'float_a_shares', labelKey: 'columns.floatShares', format: 'compact', width: 70 },
]

export function clampColumnWidth(column: ColumnGeometry, width: number): number {
  return Math.min(column.max, Math.max(column.min, Math.round(width)))
}

export function autoColumnWidth(column: ColumnGeometry, current: number, measured: number, manual: boolean): number {
  return manual ? current : clampColumnWidth(column, Math.max(current, measured))
}

export function columnOffsets(ids: readonly string[], width: (id: string) => number): Record<string, number> {
  let offset = 0
  return Object.fromEntries(ids.map((id) => {
    const entry = [id, offset]
    offset += width(id)
    return entry
  }))
}

/** 按其余列的中点插入，固定前缀不参与换序。坐标使用包含 scrollLeft 的表格内容坐标。 */
export function reorderColumns(columns: readonly ColumnGeometry[], id: string, center: number): string[] {
  let left = 0
  const items = columns.map(({ id, width, fixed }) => {
    const item = { id, center: left + width / 2, fixed }
    left += width
    return item
  })
  return reorderAtMidpoint(items, id, center)
}

/** 表头与分组标签共用中点插入；中点和拖动坐标由各自的滚动区提供。 */
export function reorderAtMidpoint(items: readonly { id: string; center: number; fixed?: boolean }[], id: string, center: number): string[] {
  const target = items.find((item) => item.id === id)
  if (!target || target.fixed) return items.map((item) => item.id)
  const rest = items.filter((item) => item.id !== id)
  const index = rest.findIndex((item) => !item.fixed && center < item.center)
  const ids = rest.map((item) => item.id)
  ids.splice(index < 0 ? ids.length : index, 0, id)
  return ids
}

/** 可见区域比列窄时固定在可移动区左缘，由滚动视口裁切右侧。 */
export function dragColumnLeft(pointerX: number, grabOffset: number, viewportLeft: number, viewportWidth: number, fixedWidth: number, columnWidth: number, scrollLeft: number): number {
  const left = Math.max(fixedWidth, Math.min(Math.max(fixedWidth, viewportWidth - columnWidth), pointerX - viewportLeft - grabOffset))
  return left + scrollLeft
}

export function columnEdgeVelocity(pointerX: number, left: number, right: number): number {
  // 换序已经捕获指针：越过固定列或进入右区仍表达向该方向滚动的意图，不能越界后突然停滚。
  // 列的视觉位置由 dragColumnLeft 单独裁限；窄区域均分加速带，避免左右触发区重叠。
  const edge = Math.min(64, (right - left) / 2)
  if (edge <= 0) return 0
  if (pointerX < left + edge) return -600 * Math.min(1, (left + edge - pointerX) / edge)
  if (pointerX > right - edge) return 600 * Math.min(1, (pointerX - right + edge) / edge)
  return 0
}
