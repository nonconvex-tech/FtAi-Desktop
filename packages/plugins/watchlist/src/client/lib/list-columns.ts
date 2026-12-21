import {
  watchlistDetailColumns,
  type ColumnGeometry,
  type WatchlistDetailColumn,
} from "../components/watchlist-columns.ts";
const DEFAULT_MIN_WIDTH = 60;
const DEFAULT_MAX_WIDTH = 180;
const WIDE_MAX_WIDTH = 240;
type ChartKey = "twoDay" | "weeklyDailyKline";
export const chartColumns = [
  {
    key: "twoDay",
    labelKey: "columns.twoDayChart",
    ariaKey: "chart.aria.twoDay",
    width: 80,
    min: 64,
  },
  {
    // 五根 K 线在图内按固定间距居中，列宽只需容下表头标签。
    key: "weeklyDailyKline",
    labelKey: "columns.weeklyDailyKline",
    ariaKey: "chart.aria.weeklyDailyKline",
    width: 56,
    min: 48,
  },
] as const satisfies ReadonlyArray<{
  key: ChartKey;
  labelKey: string;
  ariaKey: string;
  width: number;
  min: number;
}>;

export type ListColumn = ColumnGeometry & { labelKey: string } & (
    | { kind: "base"; key: "symbol" | "name" | "close" | "change_rate" }
    | { kind: "detail"; detail: WatchlistDetailColumn }
    | { kind: "chart"; chart: (typeof chartColumns)[number] }
  );
// 只有代码与名称吸附左侧：行情列越多，固定四列会让窄分栏几乎没有可滚动空间。
const baseColumns: ListColumn[] = [
  {
    id: "symbol",
    key: "symbol",
    kind: "base",
    labelKey: "columns.symbol",
    width: 82,
    min: 64,
    max: 160,
    fixed: true,
  },
  {
    id: "name",
    key: "name",
    kind: "base",
    labelKey: "columns.name",
    width: 90,
    min: 52,
    max: WIDE_MAX_WIDTH,
    fixed: true,
  },
  {
    id: "close",
    key: "close",
    kind: "base",
    labelKey: "columns.close",
    width: 80,
    min: DEFAULT_MIN_WIDTH,
    max: DEFAULT_MAX_WIDTH,
    fixed: false,
  },
  {
    id: "change_rate",
    key: "change_rate",
    kind: "base",
    labelKey: "columns.change",
    width: 70,
    min: DEFAULT_MIN_WIDTH,
    max: DEFAULT_MAX_WIDTH,
    fixed: false,
  },
];
const detailColumns: ListColumn[] = watchlistDetailColumns.map((detail) => ({
  id: detail.key,
  kind: "detail",
  labelKey: detail.labelKey,
  detail,
  width: detail.width,
  min: DEFAULT_MIN_WIDTH,
  max: DEFAULT_MAX_WIDTH,
  fixed: false,
}));
const listColumnById = new Map<string, ListColumn>(
  [
    ...baseColumns,
    ...chartColumns.map(
      (chart): ListColumn => ({
        id: chart.key,
        kind: "chart",
        labelKey: chart.labelKey,
        chart,
        width: chart.width,
        min: chart.min,
        max: WIDE_MAX_WIDTH,
        fixed: false,
      }),
    ),
    ...detailColumns,
  ].map((column) => [column.id, column]),
);
// 初始列序参照行情终端习惯：两日图紧贴名称，价格与涨跌成组，随后是高低振幅与量能；
// 未列出的 detail 列按共享定义顺序排在最后，不改动详情页「行情数据」板块的顺序。
const LEADING_LIST_COLUMN_IDS = [
  "symbol",
  "name",
  "twoDay",
  "close",
  "change",
  "change_rate",
  "amplitude",
  "high",
  "low",
  "turnover_rate",
  "volume",
  "turnover",
  "weeklyDailyKline",
] as const;
const leadingColumnIds: ReadonlySet<string> = new Set(LEADING_LIST_COLUMN_IDS);
export const listColumns: readonly ListColumn[] = [
  ...LEADING_LIST_COLUMN_IDS.map((id) => listColumnById.get(id)!),
  ...detailColumns.filter(
    (column) =>
      !leadingColumnIds.has(column.id),
  ),
];

export type ListColumnConfig = {
  order: string[];
  hidden: string[];
  widths: Record<string, number>;
};

export const REQUIRED_LIST_COLUMN_IDS = ["symbol", "name"] as const;
const requiredColumnIds: ReadonlySet<string> = new Set(REQUIRED_LIST_COLUMN_IDS);
function isRequiredColumn(id: string): boolean {
  return requiredColumnIds.has(id);
}
const listColumnIds = listColumns.map((column) => column.id);
const listColumnIdSet = new Set(listColumnIds);

export function defaultListColumnConfig(): ListColumnConfig {
  return { order: [...listColumnIds], hidden: [], widths: {} };
}

/** 用户手动设成默认宽度也会锁住自动测量，仍需允许重置。 */
export function hasCustomListColumns(config: ListColumnConfig | null): boolean {
  return !!config && (config.hidden.length > 0 || Object.keys(config.widths).length > 0 ||
    config.order.some((id, index) => id !== listColumnIds[index]));
}

function clampStoredWidth(column: ListColumn, value: number): number {
  return Math.min(column.max, Math.max(column.min, value));
}

/** 偏好可能来自旧版本或手工修改；始终补齐新增列，并强制代码、名称保留在固定前缀。 */
export function normalizeListColumnConfig(value: unknown): ListColumnConfig | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const order = Array.isArray(record.order)
    ? record.order.filter((id): id is string => typeof id === "string" && listColumnIdSet.has(id))
    : [];
  const hidden = Array.isArray(record.hidden)
    ? record.hidden.filter(
        (id): id is string =>
          typeof id === "string" &&
          listColumnIdSet.has(id) &&
          !isRequiredColumn(id),
      )
    : [];
  const uniqueOrder = [...new Set([...order, ...listColumnIds])];
  const normalizedOrder = [
    ...REQUIRED_LIST_COLUMN_IDS,
    ...uniqueOrder.filter((id) => !isRequiredColumn(id)),
  ];
  const widths: Record<string, number> = {};
  if (typeof record.widths === "object" && record.widths !== null && !Array.isArray(record.widths)) {
    for (const [id, value] of Object.entries(record.widths)) {
      const column = listColumnById.get(id);
      if (column && typeof value === "number" && Number.isFinite(value))
        widths[id] = clampStoredWidth(column, value);
    }
  }
  return {
    order: normalizedOrder,
    hidden: [...new Set(hidden)],
    widths,
  };
}

export function visibleListColumns(config: ListColumnConfig, split = false): ListColumn[] {
  const hidden = new Set(config.hidden);
  return config.order.flatMap((id) => {
    const column = listColumnById.get(id);
    if (!column || hidden.has(id)) return [];
    // 分栏把左区多出的 8px 给两日图，避免露出下一列。全宽列表和已保存列宽各自沿用原值。
    const width = config.widths[id] ?? (split && id === "twoDay" ? 88 : undefined);
    return width === undefined
      ? [column]
      : [{ ...column, width: clampStoredWidth(column, width) }];
  });
}

export function setListColumnHidden(
  config: ListColumnConfig,
  id: string,
  hidden: boolean,
): ListColumnConfig {
  if (!listColumnIdSet.has(id) || isRequiredColumn(id)) return config;
  const nextHidden = new Set(config.hidden);
  if (hidden) nextHidden.add(id);
  else nextHidden.delete(id);
  return { ...config, hidden: [...nextHidden] };
}

/** 把拖动和手动调宽的结果合并回全量配置，隐藏列仍保留在原顺序中，恢复显示时回到原位置。 */
export function updateListColumnLayout(
  config: ListColumnConfig,
  visibleOrder: readonly string[],
  widths: Readonly<Record<string, number>>,
): ListColumnConfig {
  const visible = [...new Set(visibleOrder.filter((id) => listColumnIdSet.has(id)))];
  const hidden = new Set(config.hidden);
  // 拖动只会返回可见列；按旧配置的槽位把隐藏列插回去，避免恢复显示时跳到末尾。
  let visibleIndex = 0;
  const order = config.order.flatMap((id) => {
    if (!listColumnIdSet.has(id)) return [];
    if (hidden.has(id)) return [id];
    const next = visible[visibleIndex++];
    return next === undefined ? [] : [next];
  });
  order.push(...visible.slice(visibleIndex));
  return normalizeListColumnConfig({
    order,
    hidden: [...hidden],
    widths: { ...config.widths, ...widths },
  }) ?? defaultListColumnConfig();
}
