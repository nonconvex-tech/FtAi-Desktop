/**
 * 「市场」标签展示的固定标的。指数代码按上游行情接口实测可取到行情与分时的为准（2026-11 核对）；
 * 接口没有指数列表，名单在这里维护。涨跌家数、排行、资金流与概念板块暂无接口，不在这里出现。
 */

/** 市场标签的三个子页。 */
export const MARKET_PAGE_IDS = ['overview', 'indices', 'sectors'] as const
export type MarketPageId = typeof MARKET_PAGE_IDS[number]

export function isMarketPageId(value: string): value is MarketPageId {
  return (MARKET_PAGE_IDS as readonly string[]).includes(value)
}

/** 综合页「重点指数」的分组。中证2000、中证全指、中证A500 取不到，不找替代。 */
export const MARKET_KEY_INDEX_GROUPS = {
  broad: [
    '000001.SH', // 上证指数
    '399001.SZ', // 深证成指
    '399006.SZ', // 创业板指
    '000688.SH', // 科创50
    '899050.BJ', // 北证50
    '000300.SH', // 沪深300
    '000016.SH', // 上证50
    '000905.SH', // 中证500
    '000852.SH', // 中证1000
    '399317.SZ', // 国证A指：国证的全 A 指数，只以本名出现，不当万得全A，成交额也不当全市场成交额
  ],
  sse: [
    '000001.SH', // 上证指数
    '000016.SH', // 上证50
    '000010.SH', // 上证180
    '000009.SH', // 上证380
    '000688.SH', // 科创50
    '000698.SH', // 科创100
    '000680.SH', // 科创综指
  ],
  szse: [
    '399001.SZ', // 深证成指
    '399330.SZ', // 深证100
    '399006.SZ', // 创业板指
    '399673.SZ', // 创业板50
    '399106.SZ', // 深证综指
    '399102.SZ', // 创业板综
  ],
  bse: [
    '899050.BJ', // 北证50
    '899601.BJ', // 北证专精特新
  ],
} as const satisfies Record<string, readonly string[]>
export type MarketKeyIndexGroupId = keyof typeof MARKET_KEY_INDEX_GROUPS
export const MARKET_KEY_INDEX_GROUP_IDS = Object.keys(MARKET_KEY_INDEX_GROUPS) as MarketKeyIndexGroupId[]

/**
 * 行业与主题指数按发布方的系列分组：几套行业标准口径不同、彼此重叠，也都不完整，不混成一张行业表。
 * 主题每个题材只取一只；与行业系列重复的（银行、证券、传媒、有色）不放进主题。
 */
export const MARKET_SECTOR_SERIES = {
  sseIndustry: Array.from({ length: 10 }, (_, index) => `${String(32 + index).padStart(6, '0')}.SH`), // 上证行业 000032–000041
  csiIndustry: [
    '000986.SH', // 全指能源
    '000987.SH', // 全指材料
    '000989.SH', // 全指可选
    '000991.SH', // 全指医药
    '000993.SH', // 全指信息
  ],
  cniIndustry: [
    '399395.SZ', // 国证有色
    '399396.SZ', // 国证食品
    '399394.SZ', // 国证医药
    '399431.SZ', // 国证银行
    '399389.SZ', // 国证通信
    '399393.SZ', // 国证地产
    '399440.SZ', // 国证钢铁
    '399433.SZ', // 国证交运
    '399435.SZ', // 国证农牧
    '399439.SZ', // 国证油气
  ],
  csswIndustry: [
    '399707.SZ', // CSSW证券
    '399810.SZ', // CSSW传媒
    '399811.SZ', // CSSW电子
  ],
  theme: [
    '399997.SZ', // 中证白酒
    '399967.SZ', // 中证军工
    '399363.SZ', // 国证算力
    '399284.SZ', // AI 50
    '399283.SZ', // 机器人50
    '000685.SH', // 科创芯片
    '399418.SZ', // 数据要素
    '399994.SZ', // 信息安全
    '399970.SZ', // 中证移动互联
    '399976.SZ', // CS新能车
    '399808.SZ', // 中证新能
    '399998.SZ', // 中证煤炭
    '399989.SZ', // 中证医疗
    '399812.SZ', // 养老产业
    '399974.SZ', // 国企改革
  ],
} as const satisfies Record<string, readonly string[]>
export type MarketSectorSeriesId = keyof typeof MARKET_SECTOR_SERIES
export const MARKET_SECTOR_SERIES_IDS = Object.keys(MARKET_SECTOR_SERIES) as MarketSectorSeriesId[]

export const MARKET_KEY_INDEX_SYMBOLS = [...new Set(Object.values(MARKET_KEY_INDEX_GROUPS).flat())]
export const MARKET_SECTOR_SYMBOLS = Object.values(MARKET_SECTOR_SERIES).flat()

const SECTOR_SERIES_BY_SYMBOL = new Map(
  MARKET_SECTOR_SERIES_IDS.flatMap((id) => MARKET_SECTOR_SERIES[id].map((symbol) => [symbol, id] as const)),
)

export function sectorSeriesOf(symbol: string): MarketSectorSeriesId | null {
  return SECTOR_SERIES_BY_SYMBOL.get(symbol) ?? null
}

/** 涨跌幅的几个区间，都是服务端给的字段，前端不计算。 */
export const MARKET_CHANGE_PERIODS = ['day', 'day5', 'day20'] as const
export type MarketChangePeriod = typeof MARKET_CHANGE_PERIODS[number]

/** 按某个值从高到低排；没有值的排在最后，相同时保持原顺序。 */
export function sortByChangeRate<T>(items: readonly T[], rateOf: (item: T) => number | null): T[] {
  return [...items].sort((a, b) => (rateOf(b) ?? -Infinity) - (rateOf(a) ?? -Infinity))
}

/**
 * 小窗「市场行情」的沪深大盘。万得全A 取不到，用国证A指代替，按本名显示（见上面重点指数的注释）。
 */
export const MINI_MARKET_INDEX_SYMBOLS = [
  '000001.SH', // 上证指数
  '399001.SZ', // 深证成指
  '000300.SH', // 沪深300
  '000688.SH', // 科创50
  '399006.SZ', // 创业板指
  '399317.SZ', // 国证A指
] as const
/** 小窗的「行业板块」从几套行业系列里一起排；「主题指数」用主题系列代替概念板块（没有概念板块接口）。 */
export const MINI_MARKET_INDUSTRY_SYMBOLS = [
  ...MARKET_SECTOR_SERIES.sseIndustry,
  ...MARKET_SECTOR_SERIES.csiIndustry,
  ...MARKET_SECTOR_SERIES.cniIndustry,
  ...MARKET_SECTOR_SERIES.csswIndustry,
]
export const MINI_MARKET_THEME_SYMBOLS = MARKET_SECTOR_SERIES.theme
export const MINI_MARKET_TOP_COUNT = 6

/** 一组标的的行情：缺键为加载中，null 为没有数据或加载失败（同 useMarketQuotes）。 */
type QuoteMap = Readonly<Record<string, { change_rate: { toNumber(): number } | null } | null | undefined>>
export type MarketBlockStatus = 'loading' | 'error' | 'empty' | 'ready'

/** 一块固定标的的状态：全部还没回来是加载中，全部落空是出错，其余照常显示（个别缺值显示占位符）。 */
export function marketBlockStatus(symbols: readonly string[], infos: QuoteMap): MarketBlockStatus {
  if (symbols.every((symbol) => infos[symbol] === undefined)) return 'loading'
  if (symbols.every((symbol) => infos[symbol] === null)) return 'error'
  return 'ready'
}

/**
 * 按当日涨幅取前 count 只。等这一块全部回来再排：边到边排会让前几名来回跳。
 * 没有涨跌幅的不参与排名；都没有时为空。
 */
export function topByChangeRate(
  symbols: readonly string[],
  infos: QuoteMap,
  count = MINI_MARKET_TOP_COUNT,
): { status: MarketBlockStatus; symbols: string[] } {
  if (symbols.some((symbol) => infos[symbol] === undefined)) return { status: 'loading', symbols: [] }
  if (symbols.every((symbol) => infos[symbol] === null)) return { status: 'error', symbols: [] }
  const rateOf = (symbol: string) => infos[symbol]?.change_rate?.toNumber() ?? null
  const ranked = sortByChangeRate(symbols.filter((symbol) => rateOf(symbol) !== null), rateOf).slice(0, count)
  return { status: ranked.length ? 'ready' : 'empty', symbols: ranked }
}
