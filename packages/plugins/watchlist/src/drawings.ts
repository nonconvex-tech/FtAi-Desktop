import { defineDomain, domainTable } from '@ftai/plugin-sdk/host'
import type { StockChartDrawing, StockChartDrawingTool } from '@ftai/plugin-sdk/stock-chart'

export type { StockChartDrawing } from './types.ts'

/**
 * 宿主侧画线校验常量（与 `@ftai/plugin-sdk/stock-chart` 保持一致，由单测守卫防漂移）。
 * 插件宿主产物经 tsc 直接交由插件运行时加载，运行时仅重映射 `@ftai/plugin-sdk/host` 而不携带
 * `@ftai/plugin-sdk`，因此宿主侧不能在运行时导入 `@ftai/plugin-sdk/stock-chart` 的值。
 */
export const DRAWING_LIMITS = { perSymbol: 200, textLength: 200 } as const
export const DRAWING_POINT_COUNTS = {
  horizontalLine: 1,
  verticalLine: 1,
  arrowSegment: 2,
  triangle: 3,
  ellipse: 2,
  ray: 2,
  segment: 2,
  straightLine: 2,
  parallelChannel: 3,
  priceChannel: 3,
  fibonacci: 2,
  rect: 2,
  text: 1,
} as const satisfies Record<StockChartDrawingTool, number>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 写入和恢复使用同一套校验；单只标的的文件无效时由存储域备份后跳过。 */
export function isDrawings(value: unknown): value is StockChartDrawing[] {
  if (!Array.isArray(value) || value.length > DRAWING_LIMITS.perSymbol) return false
  const ids = new Set<string>()
  for (const item of value) {
    if (!record(item) || typeof item.id !== 'string' || !item.id || ids.has(item.id)
        || typeof item.locked !== 'boolean' || typeof item.tool !== 'string'
        || !Object.hasOwn(DRAWING_POINT_COUNTS, item.tool)) return false
    const count = DRAWING_POINT_COUNTS[item.tool as StockChartDrawingTool]
    if (!Array.isArray(item.points) || item.points.length !== count ||
        !item.points.every(point => record(point) && Number.isFinite(point.timeMillis) && Number.isFinite(point.price)
          && (point.ratio === undefined || Number.isFinite(point.ratio)))) return false
    // 复权换算：画线时的口径，与每个点对所在 K 线收盘价的比例（界面侧 drawing-adjust.ts）；旧画线两者都没有。
    if (item.adjust !== undefined && item.adjust !== 'None' && item.adjust !== 'Forward' && item.adjust !== 'Backward') return false
    if (item.tool === 'text'
      ? typeof item.text !== 'string' || Array.from(item.text).length > DRAWING_LIMITS.textLength
      : item.text !== undefined) return false
    if (item.style !== undefined && (!record(item.style) ||
        (item.style.color !== undefined && (typeof item.style.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(item.style.color))))) return false
    ids.add(item.id)
  }
  return true
}

export const DRAWINGS_DOMAIN = defineDomain({
  // 存储域只接受小写字母、数字和下划线。
  name: 'watchlist_drawings',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    symbols: domainTable<string, { drawings: StockChartDrawing[] }>({
      parse(value) {
        if (!record(value) || !isDrawings(value.drawings)) throw new Error('invalid drawings record')
        return { drawings: value.drawings }
      },
      safeParse: value => ({ success: record(value) && isDrawings(value.drawings) }),
    }),
  },
})
