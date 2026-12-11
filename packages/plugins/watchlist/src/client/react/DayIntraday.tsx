import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Button,
  StockChart,
  stockChartOptions,
  type StockChartCandle,
  type StockChartIntradayPane,
} from "@ftai/plugin-sdk/app";
import { WEEK_TRADING_DAYS, type DayIntraday } from "@ftai/market-data";
import { IconX } from "@tabler/icons-react";
import { shanghaiDay } from "../components/watchlist-financials.ts";
import {
  clampPanelRect,
  movePanelRect,
  panelMinHeight,
  panelDefaultSize,
  panelRectOnOpen,
  type PanelGesture,
  type PanelRect,
  type ResizeEdge,
} from "../lib/day-intraday-panel.ts";
import { OptionBar } from "./Controls.tsx";
import { useBlock, useEnvironment, useMessages } from "./context.tsx";
import { Spinner } from "./status.tsx";

// 缩放热区贴着面板内缘：边 6px 宽、角 10px 见方，叠在内容之上（z-[1]），角压在两条边的端头上。
const RESIZE_HANDLES: Record<ResizeEdge, string> = {
  n: "inset-x-2.5 top-0 h-1.5 cursor-ns-resize",
  s: "inset-x-2.5 bottom-0 h-1.5 cursor-ns-resize",
  e: "inset-y-2.5 right-0 w-1.5 cursor-ew-resize",
  w: "inset-y-2.5 left-0 w-1.5 cursor-ew-resize",
  ne: "right-0 top-0 size-2.5 cursor-nesw-resize",
  sw: "bottom-0 left-0 size-2.5 cursor-nesw-resize",
  nw: "left-0 top-0 size-2.5 cursor-nwse-resize",
  se: "bottom-0 right-0 size-2.5 cursor-nwse-resize",
};
const viewportSize = () => ({
  width: window.innerWidth,
  height: window.innerHeight,
});

/**
 * 日 K（周 K）上双击某一根后浮出的「历史分时」：与详情的分时图同一个 StockChart、同一组分时副图（选择与详情共用，由父级读写），
 * 数据换成那一天的（见 loadDayIntraday，分时按惯例是实际成交价、不复权）；`week` 时换成那一周各交易日的多日分时（见 loadWeekIntraday）。
 * 不是模态：可以拖着标题栏移开、继续看身后的 K 线，再双击别的日子就地换内容，同时只有一个。
 * `day` 为 null 时关闭；换一天会取消上一天的在途请求，关闭与卸载同样取消。按 Esc、点关闭时请求关闭，应用窗口失焦不关（切到别的应用对照着看时浮层还在）；
 * 切标的、切周期、切行情/资料由父级置空，关详情 tab 与离开自选页时随父级卸载。
 * 每次打开都在应用窗口右下角、缺省大小；拖动与缩放只在这次打开期间有效，关了不记。
 */
export function DayIntradayDialog({
  symbol,
  name,
  day,
  week,
  showVwap,
  pricePrecision,
  panes,
  paneOrder,
  onPaneOrder,
  onSelectPane,
  onClose,
}: {
  symbol: string;
  name: string;
  day: StockChartCandle | null;
  /** 周 K 上双击：`day` 是那一根周 K，显示那一周的多日分时。 */
  week: boolean;
  showVwap: boolean;
  /** 价格位数，按品种由调用方给出（见 watchlistPriceDigits）。 */
  pricePrecision: number;
  panes: readonly StockChartIntradayPane[];
  paneOrder: readonly string[] | undefined;
  onPaneOrder(order: string[]): void;
  onSelectPane(pane: StockChartIntradayPane): void;
  onClose(): void;
}) {
  const { data } = useEnvironment(),
    { t, d } = useMessages(),
    titleId = useId(),
    open = day !== null;
  const { block, retry } = useBlock(
    `day-intraday:${symbol}:${week ? "week" : "day"}:${day?.closeTimeMillis}`,
    async (signal) => {
      if (!day) return null;
      // 量比的基准与详情一致（当天加前 N 个交易日的 5 分钟 K），截至那天收盘；失败只让量比缺值，不挡主图。
      // 日 K 的时间戳落在当天哪一刻由上游定，按上海日期取 15:01，与 loadDayIntraday 的游标一致。
      const until = Date.parse(
        `${shanghaiDay(day.closeTimeMillis)}T15:01:00+08:00`,
      );
      // 周按一周至多的交易日数取量比基准，节假日少几天的周多出来的几天只是用不上。
      const [intraday, volumeBasePoints] = await Promise.all([
        week
          ? data.loadWeekIntraday(symbol, day.closeTimeMillis, signal)
          : data.loadDayIntraday(symbol, day.closeTimeMillis, signal),
        data
          .loadIntradayVolumeBase(
            symbol,
            (week ? WEEK_TRADING_DAYS : 1) + stockChartOptions.volumeRatioBaseDays,
            signal,
            until,
          )
          .catch(() => []),
      ]);
      const days = new Set(
        intraday.points.map((point) => shanghaiDay(point.timeMillis)),
      ).size;
      return { ...intraday, volumeBasePoints, days };
    },
    { enabled: open, empty: (value: DayIntraday) => !value.points.length },
  );
  const formatDate = (millis: number) =>
    d(millis, {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  // 周的标题是首尾两个交易日，取到数据前先只写周 K 那一天。
  const weekPoints = week && block.data ? block.data.points : [],
    weekRange = weekPoints.length
      ? t("detail.dayIntraday.weekRange", {
          start: formatDate(weekPoints[0]!.timeMillis),
          end: formatDate(weekPoints[weekPoints.length - 1]!.timeMillis),
        })
      : null;
  // 日期与星期分开格式化：合在一个 Intl 选项里中文会变成「2026年03月16日星期一」，标题要的是数字日期加星期。
  const dateLabel = day
      ? d(day.closeTimeMillis, {
          timeZone: "Asia/Shanghai",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        })
      : "",
    weekdayLabel = day
      ? d(day.closeTimeMillis, { timeZone: "Asia/Shanghai", weekday: "long" })
      : "";
  const paneOptions = stockChartOptions.intradayPanes
    .map((value) => ({
      value,
      label: t(`detail.intradayPanes.options.${value}`),
    }));

  const paneCount = panes.length,
    [rect, setRect] = useState<PanelRect>(() =>
      panelRectOnOpen(paneCount, viewportSize()),
    ),
    // 这次打开期间用户是否缩放过：缩放过的大小要在增减副图时保住，下次打开清掉。
    resized = useRef(false);
  useLayoutEffect(() => {
    if (!open) return;
    resized.current = false;
    setRect(panelRectOnOpen(paneCount, viewportSize()));
  }, [open]);
  // 增减副图：这次没缩放过按新的缺省高度，缩放过只把高度抬到新的最小值；底边出了视口时夹回。
  useLayoutEffect(() => {
    setRect((value) =>
      clampPanelRect(
        {
          ...value,
          height: resized.current
            ? value.height
            : panelDefaultSize(paneCount).height,
        },
        viewportSize(),
        panelMinHeight(paneCount),
      ),
    );
  }, [paneCount]);
  useEffect(() => {
    if (!open) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const resize = () =>
      setRect((value) =>
        clampPanelRect(value, viewportSize(), panelMinHeight(paneCount)),
      );
    window.addEventListener("keydown", keydown);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("resize", resize);
    };
  }, [open, paneCount, onClose]);

  const gesture = useRef<{
    kind: PanelGesture;
    x: number;
    y: number;
    start: PanelRect;
  } | null>(null);
  const gestureHandlers = (kind: PanelGesture) => ({
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (
        event.button !== 0 ||
        (kind === "move" && (event.target as HTMLElement).closest("button"))
      )
        return;
      gesture.current = {
        kind,
        x: event.clientX,
        y: event.clientY,
        start: rect,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const own = gesture.current;
      if (!own) return;
      setRect(
        movePanelRect(
          own.kind,
          own.start,
          event.clientX - own.x,
          event.clientY - own.y,
          viewportSize(),
          panelMinHeight(paneCount),
        ),
      );
    },
    onPointerUp: endGesture,
    onPointerCancel: endGesture,
  });
  function endGesture() {
    const own = gesture.current;
    if (!own) return;
    if (own.kind !== "move") resized.current = true;
    gesture.current = null;
  }
  if (!day) return null;
  // 浮层压在详情之上、不受详情容器的裁剪与 containment 影响，挂到 body。
  return createPortal(
    <div
      role="dialog"
      aria-labelledby={titleId}
      className="popover-card fixed z-50 flex flex-col overflow-hidden rounded-md bg-popover text-popover-foreground"
      style={{
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }}
    >
      {/* 标题栏即拖动把手 */}
      <div
        className="relative flex h-7 shrink-0 cursor-move select-none items-center justify-center border-b border-border-subtle px-8"
        {...gestureHandlers("move")}
      >
        <h2 id={titleId} className="truncate text-xs font-medium">
          {week
            ? t("detail.dayIntraday.weekTitle", {
                range: weekRange ?? dateLabel,
              })
            : t("detail.dayIntraday.title", {
                date: dateLabel,
                weekday: weekdayLabel,
              })}
        </h2>
        <Button
          variant="ghost"
          size="icon-2xs"
          className="absolute right-1.5"
          aria-label={t("detail.dayIntraday.close")}
          onClick={onClose}
        >
          <IconX className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-2 pb-2 pt-1">
        {block.status === "loading" ? (
          <Spinner className="min-h-0 flex-1 justify-center" />
        ) : block.status === "error" ? (
          <div
            role="alert"
            className="flex min-h-0 flex-1 flex-col items-center justify-center"
          >
            <p className="text-xs text-destructive">{t("detail.error")}</p>
            <Button variant="outline" size="xs" className="mt-2" onClick={retry}>
              {t("detail.retry")}
            </Button>
          </div>
        ) : block.status === "empty" || !block.data ? (
          <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
            {t("detail.dayIntraday.empty")}
          </div>
        ) : (
          <>
            <div className="flex min-h-0 flex-1">
              <StockChart
                series={{ kind: "intraday", points: block.data.points }}
                previousClose={block.data.previousClose}
                pricePrecision={pricePrecision}
                showIntradayVwap={showVwap}
                intradayVolumeBasePoints={block.data.volumeBasePoints}
                intradayIndicatorCandles={block.data.indicatorCandles}
                intradayPanes={panes}
                intradayDays={block.data.days}
                detail
                volumePane
                detailName={name}
                detailPeriod=""
                fill
                description={t("detail.dayIntraday.description", {
                  name,
                  date: weekRange ?? dateLabel,
                })}
              />
            </div>
            {!!paneOptions.length && (
              <div className="shrink-0">
                <OptionBar
                  label={t("detail.intradayPanes.label")}
                  options={paneOptions}
                  order={paneOrder}
                  onOrder={onPaneOrder}
                  selected={panes}
                  onSelect={(value) =>
                    onSelectPane(value as StockChartIntradayPane)
                  }
                />
              </div>
            )}
          </>
        )}
      </div>
      {(Object.keys(RESIZE_HANDLES) as ResizeEdge[]).map((edge) => (
        <div
          key={edge}
          className={`absolute z-[1] touch-none ${RESIZE_HANDLES[edge]}`}
          aria-hidden="true"
          {...gestureHandlers(edge)}
        />
      ))}
    </div>,
    document.body,
  );
}
