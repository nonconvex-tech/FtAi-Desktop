import type { StockTradingStatus } from "@ftai/market-data";
import type { MessageScope } from "@ftai/plugin-sdk/features";

const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
const SHANGHAI_OFFSET_MILLIS = 8 * 60 * 60 * 1000;
const DAY_MILLIS = 24 * 60 * 60 * 1000;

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
  marketStatus: StockTradingStatus | null;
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
  const timedHintKey = input.signedIn
    ? "syncStatus.hint.timed"
    : "syncStatus.hint.timedSignedOut";

  switch (input.marketStatus) {
    case "open":
      if (realtime) {
        return {
          kind: "live",
          dotClass: "bg-status-online",
          pulse: true,
          isError: false,
          shortKey: null,
          compactFallbackKey: null,
          statusTitleKey: "syncStatus.title.open",
          badgeKey: "syncStatus.badge.realtime",
          channelKey: "syncStatus.channel.realtime",
          hintKey: "syncStatus.hint.realtime",
        };
      }
      return {
        kind: "timed",
        dotClass: "bg-primary",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.timed",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.open",
        badgeKey: "syncStatus.badge.timed",
        channelKey: "syncStatus.channel.timed",
        hintKey: timedHintKey,
      };
    case "open_call_auction":
      return {
        kind: "auction",
        dotClass: "bg-status-pending",
        pulse: realtime,
        isError: false,
        shortKey: "syncStatus.short.auction",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.open_call_auction",
        badgeKey: realtime
          ? "syncStatus.badge.realtime"
          : "syncStatus.badge.timed",
        channelKey: realtime
          ? "syncStatus.channel.realtime"
          : "syncStatus.channel.timed",
        hintKey: "syncStatus.hint.auction",
      };
    case "pre_open":
      return {
        kind: "preOpen",
        dotClass: "bg-status-pending",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.preOpen",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.pre_open",
        badgeKey: realtime
          ? "syncStatus.badge.realtime"
          : "syncStatus.badge.timed",
        channelKey: realtime
          ? "syncStatus.channel.realtime"
          : "syncStatus.channel.timed",
        hintKey: "syncStatus.hint.auction",
      };
    case "lunch_break":
      return {
        kind: "lunch",
        dotClass: "bg-status-idle",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.lunch",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.lunch_break",
        badgeKey: "syncStatus.badge.paused",
        channelKey: null,
        hintKey: "syncStatus.hint.lunch",
      };
    case "closed_post_close":
      return {
        kind: "closed",
        dotClass: "bg-status-idle",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.closed",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.closed_post_close",
        badgeKey: "syncStatus.badge.closed",
        channelKey: null,
        hintKey: "syncStatus.hint.closed",
      };
    case "closed_pre_open":
      return {
        kind: "closedPreOpen",
        dotClass: "bg-status-idle",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.closedPreOpen",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.closed_pre_open",
        badgeKey: "syncStatus.badge.paused",
        channelKey: null,
        hintKey: "syncStatus.hint.closedPreOpen",
      };
    case "closed_all_day":
      return {
        kind: "closedAllDay",
        dotClass: "bg-status-idle",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.closedAllDay",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.closed_all_day",
        badgeKey: "syncStatus.badge.closedAllDay",
        channelKey: null,
        hintKey: "syncStatus.hint.closed",
      };
    case null:
    default:
      return {
        kind: "syncing",
        dotClass: "bg-status-idle",
        pulse: false,
        isError: false,
        shortKey: "syncStatus.short.syncing",
        compactFallbackKey: null,
        statusTitleKey: "syncStatus.title.syncing",
        badgeKey: "syncStatus.badge.syncing",
        channelKey: "syncStatus.channel.syncing",
        hintKey: "syncStatus.hint.syncing",
      };
  }
}

/** 按北京时间（UTC+8）判断两个时间戳是否落在同一自然日。 */
export function isSameShanghaiDay(a: number, b: number): boolean {
  return (
    Math.floor((a + SHANGHAI_OFFSET_MILLIS) / DAY_MILLIS) ===
    Math.floor((b + SHANGHAI_OFFSET_MILLIS) / DAY_MILLIS)
  );
}

/**
 * 标题栏紧凑同步时间：同一北京时间自然日展示 `HH:mm:ss`，跨日未刷新时补月日 `MM/DD HH:mm`。
 * 统一使用 24 小时制（hour12: false），避免英文环境下出现 AM/PM 挤压标题栏空间。
 */
export function formatSyncClock(
  timestamp: number,
  now: number,
  formatDate: MessageScope["d"],
): string {
  if (isSameShanghaiDay(timestamp, now)) {
    return formatDate(timestamp, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZone: SHANGHAI_TIME_ZONE,
    });
  }
  return formatDate(timestamp, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: SHANGHAI_TIME_ZONE,
  });
}

/** 浮层内完整同步时间（北京时间 YYYY/MM/DD HH:mm:ss）。 */
export function formatSyncDateTime(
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
    timeZone: SHANGHAI_TIME_ZONE,
  });
}
