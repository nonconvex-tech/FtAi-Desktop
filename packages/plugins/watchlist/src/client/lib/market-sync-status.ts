import { marketDateKey, type MarketDefinition, type MarketTradingStatus } from "@ftai/market-data";
import type { MessageScope } from "@ftai/plugin-sdk/features";

export type MarketSyncKind =
  | "offline"
  | "live"
  | "timed"
  | "auction"
  | "preOpen"
  | "lunch"
  | "closed"
  | "closedPreOpen"
  | "closedAllDay"
  | "syncing";

export interface MarketSyncStatusInput {
  connected: boolean;
  hasError: boolean;
  syncFailed: boolean;
  marketStatus: MarketTradingStatus | null;
  signedIn: boolean;
  hasRealtimeSymbols: boolean;
}

export interface MarketSyncStatusSpec {
  kind: MarketSyncKind;
  /** 状态指示灯使用的语义背景 token 类名（遵循 UI 风格守卫，不使用调色板刻度色）。 */
  dotClass: string;
  /** 是否在盘中实时推送时显示柔和呼吸光环。 */
  pulse: boolean;
  /** 异常态文字强调为 destructive。 */
  isError: boolean;
  /** 标题栏常规宽度下紧跟在圆点后的简短状态键；盘中实时推送为 null，仅展示时间。 */
  shortKey: string | null;
  /** 窄窗异常态下替换时间的超短状态键。 */
  compactFallbackKey: string | null;
  /** 浮层头部展示的完整市场状态标题键。 */
  statusTitleKey: string;
  /** 浮层右上角通道徽标键。 */
  badgeKey: string;
  /** 浮层「数据通道」行说明键；午休与休市等暂停自动更新的时段为 null，不渲染该行。 */
  channelKey: string | null;
  /** 浮层左下角状态提示键。 */
  hintKey: string;
}

/** 休市类状态共用的展示差异之外的默认值：灰点、不呼吸、非异常。 */
const IDLE_BASE = {
  dotClass: "bg-status-idle",
  pulse: false,
  isError: false,
  compactFallbackKey: null,
  channelKey: null,
} as const;

/**
 * 将运行时连接态、交易时段与订阅能力映射为标题栏同步控件的展示规格。
 * 优先级：连接或同步异常 > 交易状态 > 首次同步中。
 */
export function resolveMarketSyncStatus(
  input: MarketSyncStatusInput,
): MarketSyncStatusSpec {
  if (!input.connected || input.hasError || input.syncFailed) {
    return {
      kind: "offline",
      dotClass: "bg-status-error",
      pulse: false,
      isError: true,
      shortKey: "syncStatus.short.offline",
      compactFallbackKey: "syncStatus.short.offlineCompact",
      statusTitleKey: "syncStatus.title.offline",
      badgeKey: "syncStatus.badge.offline",
      channelKey: "syncStatus.channel.offline",
      hintKey: "syncStatus.hint.offline",
    };
  }

  const realtime = input.signedIn && input.hasRealtimeSymbols;
  const channel = realtime ? "realtime" : "timed";
  // 竞价与预开盘共用：通道随订阅能力走，灰点换成待开盘色。
  const pendingBase = {
    ...IDLE_BASE,
    dotClass: "bg-status-pending",
    pulse: realtime,
    badgeKey: `syncStatus.badge.${channel}`,
    channelKey: `syncStatus.channel.${channel}`,
    hintKey: "syncStatus.hint.auction",
  } as const;

  switch (input.marketStatus) {
    case "open":
      if (realtime) {
        return {
          ...IDLE_BASE,
          kind: "live",
          dotClass: "bg-status-online",
          pulse: true,
          shortKey: null,
          statusTitleKey: "syncStatus.title.open",
          badgeKey: "syncStatus.badge.realtime",
          channelKey: "syncStatus.channel.realtime",
          hintKey: "syncStatus.hint.realtime",
        };
      }
      return {
        ...IDLE_BASE,
        kind: "timed",
        dotClass: "bg-primary",
        shortKey: "syncStatus.short.timed",
        statusTitleKey: "syncStatus.title.open",
        badgeKey: "syncStatus.badge.timed",
        channelKey: "syncStatus.channel.timed",
        hintKey: input.signedIn
          ? "syncStatus.hint.timed"
          : "syncStatus.hint.timedSignedOut",
      };
    case "untracked":
      return {
        ...IDLE_BASE,
        kind: "timed",
        dotClass: "bg-primary",
        shortKey: "syncStatus.short.timed",
        statusTitleKey: "syncStatus.title.untracked",
        badgeKey: "syncStatus.badge.timed",
        channelKey: "syncStatus.channel.timed",
        hintKey: "syncStatus.hint.timed",
      };
    case "open_call_auction":
      return {
        ...pendingBase,
        kind: "auction",
        shortKey: "syncStatus.short.auction",
        statusTitleKey: "syncStatus.title.open_call_auction",
      };
    case "pre_open":
      return {
        ...pendingBase,
        kind: "preOpen",
        shortKey: "syncStatus.short.preOpen",
        statusTitleKey: "syncStatus.title.pre_open",
      };
    case "lunch_break":
      return {
        ...IDLE_BASE,
        kind: "lunch",
        shortKey: "syncStatus.short.lunch",
        statusTitleKey: "syncStatus.title.lunch_break",
        badgeKey: "syncStatus.badge.paused",
        hintKey: "syncStatus.hint.lunch",
      };
    case "closed_post_close":
      return {
        ...IDLE_BASE,
        kind: "closed",
        shortKey: "syncStatus.short.closed",
        statusTitleKey: "syncStatus.title.closed_post_close",
        badgeKey: "syncStatus.badge.closed",
        hintKey: "syncStatus.hint.closed",
      };
    case "closed_pre_open":
      return {
        ...IDLE_BASE,
        kind: "closedPreOpen",
        shortKey: "syncStatus.short.closedPreOpen",
        statusTitleKey: "syncStatus.title.closed_pre_open",
        badgeKey: "syncStatus.badge.paused",
        hintKey: "syncStatus.hint.closedPreOpen",
      };
    case "closed_all_day":
      return {
        ...IDLE_BASE,
        kind: "closedAllDay",
        shortKey: "syncStatus.short.closedAllDay",
        statusTitleKey: "syncStatus.title.closed_all_day",
        badgeKey: "syncStatus.badge.closedAllDay",
        hintKey: "syncStatus.hint.closed",
      };
    case null:
    default:
      return {
        ...IDLE_BASE,
        kind: "syncing",
        shortKey: "syncStatus.short.syncing",
        statusTitleKey: "syncStatus.title.syncing",
        badgeKey: "syncStatus.badge.syncing",
        channelKey: "syncStatus.channel.syncing",
        hintKey: "syncStatus.hint.syncing",
      };
  }
}

/** 按市场当地时间判断两个时间戳是否落在同一自然日。 */
export function isSameMarketDay(market: MarketDefinition, a: number, b: number): boolean {
  return marketDateKey(market, a) === marketDateKey(market, b);
}

/**
 * 标题栏紧凑同步时间（按给定市场的当地时间，标题栏用本土市场，即北京时间）：同一自然日展示 `HH:mm:ss`，跨日未刷新时补月日 `MM/DD HH:mm`。
 * 统一使用 24 小时制（hour12: false），避免英文环境下出现 AM/PM 挤压标题栏空间。
 */
export function formatSyncClock(
  market: MarketDefinition,
  timestamp: number,
  now: number,
  formatDate: MessageScope["d"],
): string {
  if (isSameMarketDay(market, timestamp, now)) {
    return formatDate(timestamp, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZone: market.timeZone,
    });
  }
  return formatDate(timestamp, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: market.timeZone,
  });
}

/** 浮层内完整同步时间（市场当地时间 YYYY/MM/DD HH:mm:ss）。 */
export function formatSyncDateTime(
  market: MarketDefinition,
  timestamp: number,
  formatDate: MessageScope["d"],
): string {
  return formatDate(timestamp, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: market.timeZone,
  });
}
