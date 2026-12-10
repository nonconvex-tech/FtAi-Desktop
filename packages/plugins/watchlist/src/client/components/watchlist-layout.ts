// 列表左内距落在代码列内（70px 内容 + 12px 内距），sticky 列随之整体固定；其余固定列保持 5px 单元格 padding。
export const WATCHLIST_BASE_COLUMN_WIDTHS = [82, 90, 80, 70] as const
export const WATCHLIST_RIGHT_MIN_WIDTH = 450
// 主分栏右区采用三段阶梯响应：≥800px（单格 ≥400px，四格舒展不压窄）展示 2×2 四周期图；
// 420–799px 自动降级为单列上下双图（上分时 + 下可切日/周/月 K），避免把图表压窄；
// 低于 420px 时由 SplitPanes 自动收起右区，不再强行挤出窄图。
export const WATCHLIST_QUAD_MIN_WIDTH = 420
export const WATCHLIST_QUAD_GRID_MIN_WIDTH = 800
// 主分栏左区最小宽度：保证默认首屏四列（代码 82 + 名称 90 + 两日图 80 + 现价 80 = 332px）完整显示、不裁切现价。
export const WATCHLIST_PRIMARY_SPLIT_LEFT_MIN_WIDTH = 340
// 主分栏未手动拖拽时的默认左区目标宽度：完整露出前六列（代码 82 + 名称 90 + 两日图 80 + 现价 80 + 涨跌 70 + 涨跌幅 70 = 472px），
// 窗口继续拉宽时把新增空间优先给右侧图表区，拉宽到 ~1540px（或收起侧栏）即可自然进入 2×2 四宫格。
export const WATCHLIST_PRIMARY_SPLIT_DEFAULT_LEFT_WIDTH = 472
export const WATCHLIST_DETAIL_LEFT_MIN_WIDTH = 450
export const WATCHLIST_DETAIL_RIGHT_MIN_WIDTH = 300
// 左右区之间的独立分栏槽（拖拽热区与切换按钮都住在里面），须与 CSS 的 --watchlist-split-gutter-width 一致。
export const WATCHLIST_SPLIT_GUTTER_WIDTH = 10
// 左区最小宽度 = 四个固定列，最窄时固定列仍完整落在视口内。
export const WATCHLIST_LEFT_MIN_WIDTH = WATCHLIST_BASE_COLUMN_WIDTHS.reduce((sum, width) => sum + width, 0)

export type WatchlistSplitLayout = {
  leftWidth: number
  rightWidth: number
  rightMinWidth: number
  rightMaxWidth: number
  canResize: boolean
}

// 左区下限由场景决定；右区默认沿用主页 450px，详情页显式传入 300px，避免改动主页既有布局。
export function resolveWatchlistSplitLayout(
  width: number,
  ratio: number,
  leftOpen: boolean,
  rightOpen: boolean,
  leftMinWidth: number,
  rightMinWidth = WATCHLIST_RIGHT_MIN_WIDTH,
): WatchlistSplitLayout {
  const available = Math.max(0, Math.floor(Number.isFinite(width) ? width : 0))
  if (!leftOpen) {
    return {
      leftWidth: 0,
      rightWidth: available,
      rightMinWidth: available,
      rightMaxWidth: available,
      canResize: false,
    }
  }
  if (!rightOpen) {
    return {
      leftWidth: available,
      rightWidth: 0,
      rightMinWidth: 0,
      rightMaxWidth: 0,
      canResize: false,
    }
  }

  const normalizedLeftMinWidth = Math.max(0, Math.floor(leftMinWidth))
  const normalizedRightMinWidth = Math.max(0, Math.floor(rightMinWidth))
  const rightMaxWidth = Math.max(0, available - normalizedLeftMinWidth)
  const resolvedRightMinWidth = Math.min(normalizedRightMinWidth, rightMaxWidth)
  const rightWidth = Math.min(
    rightMaxWidth,
    Math.max(resolvedRightMinWidth, Math.round(available * ratio)),
  )
  return {
    leftWidth: Math.max(0, available - rightWidth),
    rightWidth,
    rightMinWidth: resolvedRightMinWidth,
    rightMaxWidth,
    canResize: available > normalizedLeftMinWidth + normalizedRightMinWidth,
  }
}


/**
 * 多栏列表每栏的固定列宽（含左右各 10px 内距），按 text-sm 等宽数字实测：代码 6 位 51、现价「12,345.67」70、
 * 涨跌「-217.55」55、涨跌幅「-10.05%」59、序号表头 24。表格是 table-fixed，列宽不够时内容会被截断，所以按常见最长值留足。
 * 指数的四位数涨跌额（如「-1,234.56」）仍会被截掉末位，属少见情况，不为它再加宽。
 */
export const WATCHLIST_MULTI_COLUMN_WIDTHS = { index: 44, symbol: 72, close: 90, change: 76, change_rate: 80 } as const
/** 名称列至少放下四个汉字（56 + 内距 20），最多放到 160：再宽只剩留白，多余宽度改分给数字列。 */
const WATCHLIST_MULTI_COLUMN_NAME_MIN_WIDTH = 76
const WATCHLIST_MULTI_COLUMN_NAME_MAX_WIDTH = 160
const WATCHLIST_MULTI_COLUMN_FIXED_WIDTH = Object.values(WATCHLIST_MULTI_COLUMN_WIDTHS)
  .reduce<number>((sum, width) => sum + width, 0)
/** 每栏的最小宽度：保证每栏的所有子列都完整可见，不需要横向滚动。 */
export const WATCHLIST_MULTI_COLUMN_MIN_WIDTH = WATCHLIST_MULTI_COLUMN_FIXED_WIDTH + WATCHLIST_MULTI_COLUMN_NAME_MIN_WIDTH
/**
 * 栏数按理想栏宽取整而不是按最小栏宽：若按最小宽度切换，刚加一栏时名称列会从很宽一下掉到最窄。
 * 按 480 切换时，切换前后名称列约 160 → 118，变化不明显。
 */
export const WATCHLIST_MULTI_COLUMN_IDEAL_WIDTH = 480
/** 栏数切换的回差：拖动窗口停在阈值附近时栏数不来回跳。须小于 (理想 - 最小) 栏宽，保证不切栏时每栏仍不窄于最小宽度。 */
export const WATCHLIST_MULTI_COLUMN_HYSTERESIS = 24
/** 栏与栏之间的分隔线宽度，须与视图的 border-l-2 一致。 */
const WATCHLIST_MULTI_COLUMN_DIVIDER_WIDTH = 2

/** 多栏最多三栏：再多每栏名称列就挤不下，且一屏内的条目数已够用。 */
export const WATCHLIST_MULTI_COLUMN_MAX_COLUMNS = 3

export type WatchlistMultiColumnLayout = {
  columns: number
  rowsPerColumn: number
  /** 所有栏都放满仍有剩余：改为各栏均分并整块纵向滚动。 */
  overflow: boolean
}

export type WatchlistMultiColumnSize = {
  width: number
  height: number
  itemCount: number
  headerHeight: number
  rowHeight: number
  /** 上一次的栏数，用于回差；首次布局不传。 */
  previousColumns?: number | undefined
}

function nonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

/**
 * 栏数只由可用宽度决定（1 到 3 栏，按理想栏宽取整并带回差，每栏不窄于全部子列所需宽度，因而无需横向滚动）；
 * 条目先自上而下填满第一栏再进入下一栏，后面的空栏保留表头，栏位不随条目数跳动。
 * 三栏都放满仍有剩余时改为均分，整块纵向滚动。高度未知（0）时同样按均分处理，由调用方在量到尺寸前隐藏。
 */
export function resolveWatchlistMultiColumnLayout(size: WatchlistMultiColumnSize): WatchlistMultiColumnLayout {
  const width = Math.floor(nonNegative(size.width))
  const itemCount = Math.floor(nonNegative(size.itemCount))
  const columns = resolveColumnCount(width, size.previousColumns)
  const rowHeight = nonNegative(size.rowHeight)
  const bodyHeight = nonNegative(size.height) - nonNegative(size.headerHeight)
  // 至少一行：高度只够表头时也要能显示并滚动。
  const fit = rowHeight > 0 && size.height > 0 ? Math.max(1, Math.floor(bodyHeight / rowHeight)) : 0
  if (fit > 0 && itemCount <= columns * fit) return { columns, rowsPerColumn: fit, overflow: false }
  return { columns, rowsPerColumn: Math.max(1, Math.ceil(itemCount / columns)), overflow: true }
}

function resolveColumnCount(width: number, previousColumns: number | undefined): number {
  const clamp = (count: number) => Math.min(WATCHLIST_MULTI_COLUMN_MAX_COLUMNS, Math.max(1, count))
  const next = clamp(Math.floor(width / WATCHLIST_MULTI_COLUMN_IDEAL_WIDTH))
  if (previousColumns === undefined || previousColumns === next) return next
  const previous = clamp(Math.floor(previousColumns))
  // 相邻栏数之间的阈值附近保持原栏数，离阈值超过回差才切换；连跳多档（如窗口最大化）直接切换。
  if (Math.abs(previous - next) !== 1) return next
  const threshold = Math.max(previous, next) * WATCHLIST_MULTI_COLUMN_IDEAL_WIDTH
  return Math.abs(width - threshold) < WATCHLIST_MULTI_COLUMN_HYSTERESIS ? previous : next
}

export type WatchlistMultiColumnWidths = {
  /** 名称列宽度。 */
  name: number
  /** 每个数字列在固定宽度之外分到的额外宽度。 */
  extra: number
}

/**
 * 每栏内的列宽：名称列先吃剩余宽度，到上限后其余均分给五个固定列（数字右对齐，多出的宽度看起来只是列距变大）。
 * 这样同一栏数内宽度变化分散到全部列上，不会只有名称列忽宽忽窄。
 */
export function resolveWatchlistMultiColumnWidths(width: number, columns: number): WatchlistMultiColumnWidths {
  const count = Math.max(1, Math.floor(nonNegative(columns)))
  const columnWidth = (nonNegative(width) - WATCHLIST_MULTI_COLUMN_DIVIDER_WIDTH * (count - 1)) / count
  const rest = columnWidth - WATCHLIST_MULTI_COLUMN_FIXED_WIDTH
  const name = Math.min(WATCHLIST_MULTI_COLUMN_NAME_MAX_WIDTH, Math.max(WATCHLIST_MULTI_COLUMN_NAME_MIN_WIDTH, Math.floor(rest)))
  const fixedCount = Object.keys(WATCHLIST_MULTI_COLUMN_WIDTHS).length
  return { name, extra: Math.max(0, Math.floor((rest - name) / fixedCount)) }
}
