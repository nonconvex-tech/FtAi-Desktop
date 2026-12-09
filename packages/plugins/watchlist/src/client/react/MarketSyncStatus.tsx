import { useEffect, useRef, useState } from "react";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useMessages as useAppMessages,
} from "@ftai/plugin-sdk/app";
import { IconRefresh } from "@tabler/icons-react";
import {
  formatSyncClock,
  formatSyncDateTime,
  resolveMarketSyncStatus,
} from "../lib/market-sync-status.ts";
import { isSignedInAccount, type Environment } from "./context.tsx";
import { cn } from "./status.tsx";
import { shallowEqual, useStoreSelector } from "./store-selector.ts";

/**
 * 标题栏宽度降级阈值（基于 `.page-toolbar-path` 可用宽度）：
 * - ≥ 420px：完整态（状态灯 + 简短状态 + 时间）；
 * - 260–419px：紧凑态（状态灯 + 仅时间；异常时显示超短词）；
 * - < 260px：仅状态灯（点击仍可展开完整详情浮层）。
 */
const COMPACT_WIDTH_THRESHOLD = 420;
const DOT_ONLY_WIDTH_THRESHOLD = 260;

type DisplayMode = "full" | "compact" | "dot";

function displayModeForWidth(width: number): DisplayMode {
  if (width <= 0 || width >= COMPACT_WIDTH_THRESHOLD) return "full";
  if (width >= DOT_ONLY_WIDTH_THRESHOLD) return "compact";
  return "dot";
}

/**
 * 标题栏右侧行情同步时间控件（方案 A）：
 * 独立订阅运行时同步相关字段，报价推送与刷新只重绘本控件，不牵动左侧分段控件与个股标签条。
 */
export function MarketSyncStatus({ env }: { env: Environment }) {
  const { t, d } = useAppMessages(env.messages);
  const state = useStoreSelector(
    env.runtime,
    (value) => ({
      account: value.account,
      connected: value.connected,
      hasError: value.error !== null,
      syncFailed: value.syncFailed,
      marketStatus: value.marketStatus,
      lastSyncedAt: value.lastSyncedAt,
      refreshing: value.refreshing,
      hasRealtimeSymbols: value.hasRealtimeSymbols,
    }),
    shallowEqual,
  );
  const anchorRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<DisplayMode>("full");

  // 监听所属顶栏路径容器宽度变化（不给容器设 container-type，避免影响主窗口布局包含块）。
  useEffect(() => {
    const parent = anchorRef.current?.parentElement;
    if (!parent || typeof ResizeObserver === "undefined") return;
    const update = () => setMode(displayModeForWidth(parent.clientWidth));
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    update();
    return () => observer.disconnect();
  }, []);

  const spec = resolveMarketSyncStatus({
    connected: state.connected,
    hasError: state.hasError,
    syncFailed: state.syncFailed,
    marketStatus: state.marketStatus,
    signedIn: isSignedInAccount(state.account),
    hasRealtimeSymbols: state.hasRealtimeSymbols,
  });

  const now = Date.now();
  const clockText =
    state.lastSyncedAt !== null ? formatSyncClock(state.lastSyncedAt, now, d) : null;
  const fullTimeText =
    state.lastSyncedAt !== null
      ? formatSyncDateTime(state.lastSyncedAt, d)
      : t("detail.placeholder");

  const statusTitle = t(spec.statusTitleKey);
  const shortText = spec.shortKey ? t(spec.shortKey) : null;
  const compactFallback = spec.compactFallbackKey
    ? t(spec.compactFallbackKey)
    : shortText;

  // 常规态组合「简短状态 + 时间」，窄窗仅留时间（异常态或尚未同步时回落超短词）。
  const triggerText =
    mode === "dot"
      ? null
      : mode === "compact"
        ? spec.isError
          ? compactFallback
          : (clockText ?? compactFallback)
        : [shortText, clockText].filter(Boolean).join(" ");

  const triggerAriaLabel =
    state.lastSyncedAt !== null
      ? t("syncStatus.triggerAria", { status: statusTitle, time: fullTimeText })
      : t("syncStatus.triggerAriaNoTime", { status: statusTitle });

  return (
    <div
      ref={anchorRef}
      className="window-no-drag ml-auto flex shrink-0 items-center"
      data-watchlist-sync-status={spec.kind}
    >
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "soft-ring focus-visible:soft-ring-active inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs tabular-nums transition-colors hover:bg-accent/80",
              spec.isError
                ? "font-medium text-destructive"
                : "text-muted-foreground hover:text-foreground",
            )}
            aria-label={triggerAriaLabel}
            title={triggerAriaLabel}
          >
            <span
              aria-hidden="true"
              className="relative inline-flex size-2 shrink-0 items-center justify-center"
            >
              {spec.pulse && (
                <span
                  className={cn(
                    "watchlist-sync-pulse absolute inset-0 rounded-full",
                    spec.dotClass,
                  )}
                />
              )}
              <span className={cn("relative size-1.5 rounded-full", spec.dotClass)} />
            </span>
            {triggerText && <span className="whitespace-nowrap">{triggerText}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={4}
          collisionPadding={16}
          className="z-[60] w-72 max-w-[calc(100vw-2rem)] rounded-xl p-3 text-xs"
          aria-label={t("syncStatus.popoverAria")}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
            <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", spec.dotClass)}
              />
              <span className="truncate">{statusTitle}</span>
            </div>
            <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-2xs text-muted-foreground">
              {t(spec.badgeKey)}
            </span>
          </div>

          <dl className="mt-2 space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <dt className="shrink-0 text-muted-foreground">
                {t("syncStatus.fields.lastSyncedAt")}
              </dt>
              <dd className="truncate font-mono tabular-nums text-foreground">
                {fullTimeText}
              </dd>
            </div>
            {spec.channelKey && (
              <div className="flex items-center justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">
                  {t("syncStatus.fields.channel")}
                </dt>
                <dd className="truncate text-right text-foreground">
                  {t(spec.channelKey)}
                </dd>
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <dt className="shrink-0 text-muted-foreground">
                {t("syncStatus.fields.timeZone")}
              </dt>
              <dd className="truncate text-muted-foreground">
                {t("syncStatus.timeZoneValue")}
              </dd>
            </div>
          </dl>

          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border-subtle pt-2">
            <span role="status" className="min-w-0 truncate text-muted-foreground">
              {state.refreshing ? t("syncStatus.refreshing") : t(spec.hintKey)}
            </span>
            <Button
              variant="outline"
              size="2xs"
              className="shrink-0 gap-1"
              disabled={!state.connected || state.refreshing}
              onClick={() => void env.runtime.refresh()}
            >
              <IconRefresh
                aria-hidden="true"
                className={cn(
                  "size-3",
                  state.refreshing && "animate-spin motion-reduce:animate-none",
                )}
              />
              {t(state.refreshing ? "syncStatus.refreshing" : "syncStatus.refresh")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
