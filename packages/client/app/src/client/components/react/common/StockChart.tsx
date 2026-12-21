import type { OverlayLabel } from "@/components/shared/stock-chart/overlay-hover";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { IconCamera, IconCheck, IconChevronDown, IconHelpCircle, IconX } from "@tabler/icons-react";
import type { StockChartPriceScaleMode, StockChartProps } from "@ftai/plugin-sdk/app";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { logger } from "@/lib/logger";
import { cn } from "@/lib/utils";
import { ReactErrorBoundary } from "@/lib/react-error-boundary";
import { STOCK_CANDLE_RANGES } from "@/lib/stock-chart-data";
import {
  createStockChartController,
  type StockChartMarkPopover,
  type StockChartRangeStats,
} from "@/components/shared/stock-chart/controller";
import { createKLineChartController } from "@/components/shared/stock-chart/klinecharts/controller";
import {
  createLightweightChartController,
  type TvChartState,
} from "@/components/shared/stock-chart/lightweight-charts/controller";
import type { StockChartView } from "@/components/shared/stock-chart/model";
import type { IndicatorInfoKey } from "@/components/shared/stock-chart/types";
import { Button } from "../ui/Button";
import { Spinner } from "../ui/Spinner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "../ui/DropdownMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import "@/components/shared/stock-chart/style.css";

/** 未指定 chartHeightClass 时外壳的高度：撑满父级、紧凑行内图、默认 200px。 */
const heightClass = (props: Pick<StockChartProps, "fill" | "compact">) =>
  props.fill ? "h-full min-h-0 flex-1" : props.compact ? "h-6" : "h-50";
/** 绘制区边缘与浮层、图例的固定间隔（px）。 */
const PLOT_EDGE_GAP = 4;
/** TradingView 图例右侧给截图按钮留出的宽度（有底部栏时）与普通右边距（px）。 */
const TV_LEGEND_RIGHT_WITH_BAR = 32;
const TV_LEGEND_RIGHT = 8;
/** 标记浮层与鼠标位置的错开距离（px）。 */
const MARK_POPOVER_OFFSET = 10;

/**
 * 单个图表出错（如 echarts 对某组行情的轴范围断言失败）只替换这一格，不冒到根边界把整个应用换成启动失败页。
 * 行情换代（series 换了引用）时重试一次，盘中新数据可能已经能正常画。
 */
export function StockChart(props: StockChartProps) {
  const { t } = useCoreMessages();
  // KLineChart 与 Lightweight Charts 只接管详情 K 线（含六宫格，那里是只读模式，见各自的 controller.ts）；
  // 分时、列表小图、紧凑图等其余形态即使选了它们也仍用 ECharts。
  const engine =
    (props.engine === "klinecharts" || props.engine === "lightweightCharts") &&
    props.series.kind === "candlesticks" &&
    props.detail &&
    props.fill &&
    !props.compact
      ? props.engine
      : "echarts";
  return (
    <ReactErrorBoundary
      resetKey={props.series}
      onError={(error) =>
        logger.error("[stock-chart] render failed", {
          kind: props.series.kind,
          error,
        })
      }
      fallback={
        <div
          className={cn("stock-chart-shell flex w-full items-center justify-center text-xs text-muted-foreground", heightClass(props))}
          role="status"
        >
          {t("stockChart.failed")}
        </div>
      }
    >
      {/* 换图表库就是换一个控制器实例：按库名重新挂载，不在一个实例里来回切。 */}
      <StockChartBody key={engine} {...props} engine={engine} />
    </ReactErrorBoundary>
  );
}

function StockChartBody(props: StockChartProps) {
  const { t, locale } = useCoreMessages();
  const shell = useRef<HTMLDivElement>(null),
    container = useRef<HTMLDivElement>(null);
  const controller = useRef<
    | ReturnType<typeof createStockChartController>
    | ReturnType<typeof createKLineChartController>
    | ReturnType<typeof createLightweightChartController>
  >();
  const callbacks = useRef(props);
  const infoTrigger = useRef<HTMLButtonElement | null>(null);
  const [view, setView] = useState<StockChartView | null>(null);
  const [infoKey, setInfoKey] = useState<IndicatorInfoKey | null>(null);
  const [overlayLabel, setOverlayLabel] = useState<OverlayLabel | null>(null);
  const [markPopover, setMarkPopover] = useState<StockChartMarkPopover | null>(
    null,
  );
  const [range, setRange] = useState(props.candleRange ?? "recent60");
  const [rangeStats, setRangeStats] = useState<StockChartRangeStats | null>(null);
  const rangeCard = useRef<HTMLDivElement>(null);
  // TradingView 基座的外壳状态：图例、价格轴模式（% / log，调用方不保存时也能在本图切换）与截图后的「已复制」。
  const tv = props.engine === "lightweightCharts";
  const [tvState, setTvState] = useState<TvChartState | null>(null);
  const [scaleMode, setScaleMode] = useState<StockChartPriceScaleMode>(
    props.priceScaleMode ?? "normal",
  );
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (props.priceScaleMode) setScaleMode(props.priceScaleMode);
  }, [props.priceScaleMode]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  /** 交给控制器的输入：创建与每次提交后的更新同一份，回调经 callbacks 取最新一代。 */
  const controllerInput = () => ({
    ...props,
    priceScaleMode: scaleMode,
    onDrawingsChange: (...args: Parameters<NonNullable<StockChartProps["onDrawingsChange"]>>) => callbacks.current.onDrawingsChange?.(...args),
    onDrawingToolChange: (...args: Parameters<NonNullable<StockChartProps["onDrawingToolChange"]>>) => callbacks.current.onDrawingToolChange?.(...args),
    onSelectedDrawingChange: (...args: Parameters<NonNullable<StockChartProps["onSelectedDrawingChange"]>>) => callbacks.current.onSelectedDrawingChange?.(...args),
  });
  // 回调只在提交后换代；中断的 render 不能把未提交 props 交给正在运行的图表。
  useLayoutEffect(() => {
    callbacks.current = props;
  });
  useLayoutEffect(() => {
    const createController =
      props.engine === "klinecharts"
        ? createKLineChartController
        : props.engine === "lightweightCharts"
          ? createLightweightChartController
          : createStockChartController;
    const current = createController(
      controllerInput(),
      { t, locale: locale() },
      {
        onView: setView,
        onRange: (value) => {
          setRange(value);
          callbacks.current.onCandleRangeChange?.(value);
        },
        onZoom: (value) => callbacks.current.onCandleZoomRangeChange?.(value),
        onReachStart: () => callbacks.current.onReachStart?.(),
        onCandleDblclick: (candle) =>
          callbacks.current.onCandleDblclick?.(candle),
        onOverlayLabel: setOverlayLabel,
        onMarkPopover: setMarkPopover,
        onRangeStats: setRangeStats,
        onTvState: setTvState,
      },
    );
    controller.current = current;
    if (container.current && shell.current)
      current.mount(container.current, shell.current);
    return () => {
      current.dispose();
      if (controller.current === current) controller.current = undefined;
    };
    // 每次挂载持有自己的实例，后续输入由下面的同步 effect 送入；StrictMode 重新 setup 会创建新一代。
  }, []);
  useLayoutEffect(() => {
    const current = controller.current;
    current?.update(controllerInput(), { t, locale: locale() });
    if (current) setRange(current.range());
    current?.syncHeaders();
  });
  const rangeCardOpen = !!rangeStats?.card;
  /** 收起区间统计；返回原来是否开着。只有 ECharts 控制器有区间统计。 */
  const closeRangeStats = () => {
    const current = controller.current;
    return !!current && "closeRangeStats" in current && current.closeRangeStats();
  };
  // 统计框开着时：Esc 先关统计框（捕获阶段拦下，K 线外壳不会再拿它取消十字光标），点图与统计框以外的地方也关。
  // 图里的单击（含成交量、副图与坐标轴）与重新拖选由控制器处理。
  useEffect(() => {
    if (!rangeCardOpen) return;
    const close = closeRangeStats;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (close()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const pointerdown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (rangeCard.current?.contains(target) || container.current?.contains(target))
      )
        return;
      close();
    };
    window.addEventListener("keydown", keydown, true);
    document.addEventListener("pointerdown", pointerdown, true);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      document.removeEventListener("pointerdown", pointerdown, true);
    };
  }, [rangeCardOpen]);
  const showRange =
    view?.showCandleRange ??
    (props.detail && !props.compact && props.series.kind === "candlesticks");
  const showRangeMenu = showRange && props.candleRangeMenu !== false;
  // TradingView 基座的截图按钮与底部栏只在可缩放的详情图里有；六宫格只留精简图例。
  const tvBars = tv && !!view?.candleZoomEnabled && !view.showDetailEmpty;
  function toggleScale(mode: StockChartPriceScaleMode) {
    const next = scaleMode === mode ? "normal" : mode;
    setScaleMode(next);
    callbacks.current.onPriceScaleModeChange?.(next);
  }
  /** 截整张图复制到剪贴板；按钮短暂换成对勾。 */
  function copyScreenshot() {
    const current = controller.current;
    const canvas =
      current && "screenshot" in current ? current.screenshot() : null;
    canvas?.toBlob((blob) => {
      if (!blob) return;
      void navigator.clipboard
        .write([new ClipboardItem({ "image/png": blob })])
        .then(() => setCopied(true))
        .catch((error: unknown) =>
          logger.warn("[stock-chart] copy screenshot failed", { error }),
        );
    }, "image/png");
  }
  const drawingKeyboard = props.engine === "klinecharts" && props.drawingsEditable;
  const keyboardEnabled = drawingKeyboard || view?.keyboardEnabled || false;
  const infoName = (key: IndicatorInfoKey) =>
    t(`stockChart.indicatorInfo.items.${key}.name`);
  function help(key: IndicatorInfoKey) {
    const label = t("stockChart.indicatorInfo.open", { name: infoName(key) });
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {/* 12px 的行内帮助图标，不套按钮档位；图例容器是 pointer-events-none，所以按钮自己恢复指针事件。 */}
          <button
            type="button"
            className="focus-ring pointer-events-auto inline-flex size-3 shrink-0 items-center justify-center self-center rounded-sm text-muted-foreground hover:text-foreground"
            aria-label={label}
            onClick={(event) => {
              event.stopPropagation();
              infoTrigger.current = event.currentTarget;
              setInfoKey(key);
            }}
          >
            <IconHelpCircle className="size-3" aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    );
  }
  function tvLegendRow(row: TvChartState["rows"][number]) {
    return (
      <div key={row.key} className="flex items-baseline gap-x-2 overflow-hidden whitespace-nowrap">
        {help(row.infoKey)}
        {row.items.map((item, index) => (
          <span key={index} className="shrink-0">
            <span className="stock-chart-tv-legend__label">{item.label}</span>
            <span style={{ color: item.color }}>{item.value}</span>
          </span>
        ))}
      </div>
    );
  }
  return (
    // soft-ring 常挂：切换基座时 keyboardEnabled 会短暂为 false，若随它摘挂，重新挂上时描边色
    // 从浏览器默认的蓝色过渡到透明，整块图闪一下蓝框。不可聚焦时 focus-visible 不会命中，常挂无副作用。
    <div
      ref={shell}
      className={cn("stock-chart-shell w-full focus-ring", tv && "stock-chart-shell--tv", view?.chartHeightClass ?? heightClass(props), props.fill && "flex min-h-0 flex-col")}
      role={showRange || tvBars ? "group" : "img"}
      aria-label={
        keyboardEnabled
          ? t("stockChart.keyboardLabel", { description: props.description })
          : props.description
      }
      tabIndex={keyboardEnabled ? 0 : undefined}
      aria-keyshortcuts={
        keyboardEnabled
          ? (drawingKeyboard ? "ArrowUp ArrowDown ArrowLeft ArrowRight Escape Delete Backspace" : "ArrowUp ArrowDown ArrowLeft ArrowRight Escape")
          : undefined
      }
      onMouseDown={(event) => {
        if (!drawingKeyboard || !(event.target instanceof Element) ||
            !container.current?.contains(event.target) || event.target.closest("input"))
          return;
        // KLineChart 内层可聚焦，默认鼠标行为会把焦点从处理快捷键的外壳抢走。
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        if (drawingKeyboard && event.target !== event.currentTarget) return;
        // React 事件穿过 Portal 冒泡：说明弹窗里的按键不能驱动背后的图表。
        if (event.currentTarget.contains(event.target as Node))
          controller.current?.keydown(event.nativeEvent);
      }}
    >
      {view?.showDetailEmpty && (
        <>
          <h3
            className={cn("flex shrink-0 items-baseline gap-x-1 overflow-hidden whitespace-nowrap text-xs leading-4 tabular-nums", showRangeMenu && "pr-6")}
            style={{ paddingLeft: view.plotLeft }}
          >
            <span className="font-semibold text-foreground">
              {props.detailName || props.description}
            </span>
            {props.detailPeriod && (
              <span className="font-medium text-foreground">{props.detailPeriod}</span>
            )}
            {props.detailAdjust && (
              <span className="text-muted-foreground">
                {t(`stockChart.header.adjust.${props.detailAdjust}`)}
              </span>
            )}
          </h3>
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground"
            role="status"
          >
            {t("stockChart.empty")}
          </div>
        </>
      )}
      {props.detail && view?.detailHeader && (
        <div
          data-chart-header="main"
          className={cn("stock-chart-detail-header shrink-0 overflow-hidden", showRangeMenu && "pr-6")}
          style={{ paddingLeft: view.plotLeft }}
        >
          {view.detailHeader.rows.map((row, rowIndex) => (
            <div
              key={rowIndex}
              className={cn("flex items-baseline gap-x-2 text-xs leading-4.5 tabular-nums", row.wrap ? "stock-chart-indicator-header" : "stock-chart-detail-header__row")}
            >
              {row.items.map((item, index) => (
                <span
                  key={index}
                  className={cn("stock-chart-detail-header__item shrink-0", item.className)}
                  style={item.style}
                >
                  {item.label && (
                    <span className="text-muted-foreground">
                      {t("stockChart.header.metricLabel", {
                        label: item.label,
                      })}
                    </span>
                  )}
                  <span>{item.value}</span>
                </span>
              ))}
              {rowIndex === view.detailHeader!.rows.length - 1 &&
                view.detailHeader?.mainIndicatorInfoKey &&
                help(view.detailHeader?.mainIndicatorInfoKey)}
            </div>
          ))}
        </div>
      )}
      {showRangeMenu && (
        <div
          className="absolute right-0 top-0 z-10"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("stockChart.candleRange.label")}
                title={t("stockChart.candleRange.label")}
              >
                <IconChevronDown aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={range}
                onValueChange={(value) => {
                  if (
                    (STOCK_CANDLE_RANGES as readonly string[]).includes(value)
                  )
                    controller.current?.selectRange(value as typeof range);
                }}
                aria-label={t("stockChart.candleRange.label")}
              >
                {STOCK_CANDLE_RANGES.map((value) => (
                  <DropdownMenuRadioItem
                    key={value}
                    value={value}
                  >
                    {t(`stockChart.candleRange.options.${value}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {view?.detailVolumeHeader && (
        <div
          data-chart-header="volume"
          className="stock-chart-detail-pane-header stock-chart-detail-header__row pointer-events-none absolute z-[1] flex items-baseline gap-x-1.5 text-xs leading-4 tabular-nums"
          style={{ top: view.detailVolumeHeader.top, left: view.plotLeft, right: view.plotRight }}
        >
          {help(view.detailVolumeHeader.infoKey)}
          {view.detailVolumeHeader.items.map((item, index) => (
            <span
              key={index}
              className="stock-chart-detail-header__item shrink-0"
              style={item.style}
            >
              {t("stockChart.header.metricValue", {
                label: item.label,
                value: item.value,
              })}
            </span>
          ))}
        </div>
      )}
      {view?.detailPaneHeaders.map((pane) => (
        <div
          key={pane.key}
          data-chart-header={pane.key}
          className="stock-chart-detail-pane-header stock-chart-indicator-header pointer-events-none absolute z-[1] flex items-baseline gap-x-1 text-xs leading-4 tabular-nums"
          style={{ top: pane.top, left: view.plotLeft, right: view.plotRight }}
        >
          {help(pane.infoKey)}
          {pane.items.map((item, index) => (
            <span
              key={index}
              className="stock-chart-detail-header__item shrink-0"
              style={item.style}
            >
              {item.label === undefined
                ? item.value
                : t("stockChart.header.metricValue", {
                    label: item.label,
                    value: item.value,
                  })}
            </span>
          ))}
        </div>
      ))}
      {/* 副图数据还在加载：位置已排好，区域居中转圈（规范「自选加载态」：图表区只放图标，文案仅给读屏）。 */}
      {view?.detailPaneHeaders.map((pane) =>
        pane.loading ? (
          <div
            key={`${pane.key}-loading`}
            role="status"
            className="pointer-events-none absolute z-[1] flex items-center justify-center text-muted-foreground"
            style={{
              top: pane.bodyTop,
              height: pane.bodyHeight,
              left: view.plotLeft,
              right: view.plotRight,
            }}
          >
            <Spinner size="md" />
            <span className="sr-only">
              {t("stockChart.paneLoading", { name: infoName(pane.infoKey) })}
            </span>
          </div>
        ) : null,
      )}
      {/* 往前翻页的请求中：图左缘的小转圈，不挡拖动；翻到头不提示。 */}
      {props.loadingEarlierCandles &&
        view?.candleZoomEnabled &&
        !view.showDetailEmpty && (
          <div
            role="status"
            className="pointer-events-none absolute top-1/2 z-[1] -translate-y-1/2 text-muted-foreground"
            style={{ left: view.plotLeft + PLOT_EDGE_GAP }}
          >
            <Spinner />
            <span className="sr-only">
              {t("stockChart.loadingEarlierCandles")}
            </span>
          </div>
        )}
      {/* TradingView 式图例。前两行占与另外两个基座标题区同高（h-8）的一条，画布从同一高度开始，
          切换基座时主图不上下跳；第一行是标题与开高低收，第二行是第一组指标（通常是成交量），
          其余各组叠在画布左上角，只在可缩放的图里画。 */}
      {tv && tvState && view && !view.showDetailEmpty && (
        <>
          <div
            className="stock-chart-tv-legend flex h-8 shrink-0 flex-col overflow-hidden text-xs leading-4 tabular-nums"
            style={{ paddingLeft: view.plotLeft, paddingRight: view.plotRight + (tvBars ? TV_LEGEND_RIGHT_WITH_BAR : TV_LEGEND_RIGHT) }}
          >
            <div className="flex items-baseline gap-x-2 overflow-hidden whitespace-nowrap">
              <span className="stock-chart-tv-legend__title shrink-0">
                {tvState.title.join(" · ")}
              </span>
              {tvState.ohlc && (
                <>
                  {(["open", "high", "low", "close"] as const).map((key) => (
                    <span key={key} className="shrink-0">
                      <span className="stock-chart-tv-legend__label">
                        {t(`stockChart.tv.ohlc.${key}`)}
                      </span>
                      <span className={`stock-chart-tv-legend__${tvState.ohlc!.direction}`}>
                        {tvState.ohlc![key]}
                      </span>
                    </span>
                  ))}
                  <span className={`stock-chart-tv-legend__${tvState.ohlc.direction} shrink-0`}>
                    {tvState.ohlc.change}
                  </span>
                </>
              )}
            </div>
            {tvState.rows[0] && tvLegendRow(tvState.rows[0])}
          </div>
          {view.candleZoomEnabled && tvState.rows.length > 1 && (
            <div
              className="stock-chart-tv-legend pointer-events-none absolute left-2 top-8 z-[1] flex flex-col overflow-hidden text-xs leading-4 tabular-nums"
              style={{ maxWidth: `calc(100% - ${view.plotRight + 16}px)` }}
            >
              {tvState.rows.slice(1).map(tvLegendRow)}
            </div>
          )}
        </>
      )}
      {tvBars && view && (
        <div className="absolute top-1 z-[2]" style={{ right: view.plotRight + PLOT_EDGE_GAP }}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="stock-chart-tv-icon"
                aria-label={t(copied ? "stockChart.tv.copied" : "stockChart.tv.screenshot")}
                onClick={(event) => {
                  event.stopPropagation();
                  copyScreenshot();
                }}
              >
                {copied ? <IconCheck aria-hidden /> : <IconCamera aria-hidden />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t(copied ? "stockChart.tv.copied" : "stockChart.tv.screenshot")}
            </TooltipContent>
          </Tooltip>
        </div>
      )}
      {/* 标记浮层：标题是那根 K 线的日期，每个事件一节（事件色方块 + 标题，链接靠右），下面是名称/值行。
          尺寸见 .stock-chart-mark-popover。 */}
      {overlayLabel && (
        <div aria-hidden="true" className="stock-chart-overlay-label pointer-events-none absolute right-0 z-[2] flex -translate-y-1/2 items-center text-xs"
          style={{ left: overlayLabel.x, top: (container.current?.offsetTop ?? 0) + overlayLabel.y, color: overlayLabel.color }}>
          <span className="absolute size-1.5 -translate-x-1/2 rounded-full bg-current ring-1 ring-background" />
          <span className="h-px w-5 min-w-1.5 shrink bg-current" />
          <span className="shrink-0 break-all rounded border border-current bg-background py-px text-center" style={{ maxWidth: "calc(100% - 6px)" }}>
            <span className="text-foreground">{overlayLabel.name}</span>
          </span>
        </div>
      )}
      {markPopover && (
        <div
          role="tooltip"
          className={cn("stock-tooltip stock-chart-mark-popover surface-card glass-panel absolute z-[2] rounded-md text-xs text-popover-foreground", markPopover.flipX && "-translate-x-full", markPopover.flipY && "-translate-y-full")}
          style={{
            left: markPopover.left + (markPopover.flipX ? -MARK_POPOVER_OFFSET : MARK_POPOVER_OFFSET),
            top: markPopover.top + (markPopover.flipY ? MARK_POPOVER_OFFSET : -MARK_POPOVER_OFFSET),
          }}
          onMouseEnter={() => controller.current?.keepMarkPopover()}
          onMouseLeave={() => controller.current?.scheduleMarkHide()}
        >
          <div className="stock-tooltip__header">
            <span className="stock-tooltip__title">{markPopover.title}</span>
          </div>
          {markPopover.marks.map((mark, index) => (
            <section key={index} className={index > 0 ? "mt-3" : undefined}>
              <div className="mb-1.5 flex items-center gap-1.5">
                <span
                  className="size-2 shrink-0 rounded-sm bg-market-event"
                  aria-hidden
                />
                <span className="font-medium text-foreground">
                  {mark.title}
                </span>
                {mark.link && (
                  <Button
                    variant="link"
                    size="xs"
                    className="ml-auto"
                    onClick={() => controller.current?.openMarkLink(mark)}
                  >
                    {mark.link.label}
                  </Button>
                )}
              </div>
              <div className="stock-tooltip__rows">
                {mark.rows.map(([label, value], rowIndex) => (
                  <Fragment key={rowIndex}>
                    <span className="stock-tooltip__label">{label}</span>
                    <span className="stock-tooltip__value">{value}</span>
                  </Fragment>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {rangeStats && (
        <RangeStatsOverlay
          state={rangeStats}
          offsetTop={container.current?.offsetTop ?? 0}
          width={shell.current?.clientWidth ?? 0}
          height={container.current?.clientHeight ?? 0}
          cardRef={rangeCard}
          onClose={closeRangeStats}
        />
      )}
      <div
        ref={container}
        className={cn("stock-chart relative isolate min-h-0 w-full", props.fill ? "flex-1" : "h-full", view?.showDetailEmpty && "invisible")}
      />
      {/* TradingView 式底部栏：交易所时钟与价格轴的 % / log / 自动。时间范围与另外两个基座一样在右上角下拉菜单里，切换基座时位置不变。 */}
      {tvBars && (
        <div
          className="stock-chart-tv-bar flex h-7 shrink-0 items-center gap-0.5 px-1 text-xs tabular-nums"
          role="toolbar"
          aria-label={t("stockChart.tv.toolbar")}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <TvClock locale={locale()} format={(time) => t("stockChart.tv.clock", { time })} />
          <span className="stock-chart-tv-separator" aria-hidden />
          {(["percentage", "logarithmic"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className="stock-chart-tv-button focus-ring"
              aria-pressed={scaleMode === mode}
              title={t(`stockChart.tv.scale.${mode}.label`)}
              onClick={() => toggleScale(mode)}
            >
              {t(`stockChart.tv.scale.${mode}.short`)}
            </button>
          ))}
          <button
            type="button"
            className="stock-chart-tv-button focus-ring"
            aria-pressed={tvState?.autoScale ?? true}
            title={t("stockChart.tv.scale.auto.label")}
            onClick={() => {
              const current = controller.current;
              if (current && "resetAutoScale" in current) current.resetAutoScale();
            }}
          >
            {t("stockChart.tv.scale.auto.short")}
          </button>
        </div>
      )}
      <Dialog
        open={infoKey !== null}
        onOpenChange={(open) => {
          if (!open) setInfoKey(null);
        }}
      >
        <DialogContent
          className="max-h-[min(80vh,42rem)] overflow-y-auto" size="lg"
          onCloseAutoFocus={(event) => {
            // 说明弹窗从多个帮助按钮程序化打开；只归还仍然可见的本次触发器。
            event.preventDefault();
            const trigger = infoTrigger.current;
            infoTrigger.current = null;
            if (
              trigger?.isConnected &&
              !trigger.closest("[inert]") &&
              trigger.getClientRects().length
            )
              trigger.focus({ preventScroll: true });
          }}
        >
          <DialogHeader>
            <DialogTitle>{infoKey && infoName(infoKey)}</DialogTitle>
          </DialogHeader>
          {infoKey && (
            <div className="space-y-5 text-sm leading-6">
              {(["introduction", "calculation", "application"] as const).map(
                (section) => (
                  <section key={section}>
                    <h3 className="font-semibold text-foreground">
                      {t(`stockChart.indicatorInfo.sections.${section}`)}
                    </h3>
                    <p className="mt-1 text-muted-foreground">
                      {t(
                        `stockChart.indicatorInfo.items.${infoKey}.${section}`,
                      )}
                    </p>
                  </section>
                ),
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 底部栏的交易所时钟：A 股固定 UTC+8，每秒走一次。 */
function TvClock({
  locale,
  format,
}: {
  locale: string;
  format: (time: string) => string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return <span className="stock-chart-tv-clock ml-auto px-1">{format(time)}</span>;
}

const RANGE_CARD_WIDTH = 288;
const RANGE_CARD_GAP = 8;
/**
 * 区间统计的选区底色（只盖主图）与统计框。统计框贴在选区左侧，放不下就右侧，两边都放不下放到主图下方；
 * 下方也放不下（图太矮，会伸出图外被相邻的图盖住）时叠在主图顶部。坐标是相对图表画布的，加上画布在外壳里的 offsetTop。
 */
function RangeStatsOverlay({
  state,
  offsetTop,
  width,
  height,
  cardRef,
  onClose,
}: {
  state: StockChartRangeStats;
  offsetTop: number;
  width: number;
  height: number;
  cardRef: RefObject<HTMLDivElement>;
  onClose(): void;
}) {
  const { t } = useCoreMessages(),
    closeLabel = t("stockChart.rangeStats.close");
  const { rect, card } = state;
  const right = rect.left + rect.width;
  const [cardHeight, setCardHeight] = useState(0);
  useLayoutEffect(() => {
    setCardHeight(cardRef.current?.offsetHeight ?? 0);
  }, [card, cardRef]);
  const below = rect.top + rect.height + RANGE_CARD_GAP;
  const placement =
    rect.left - RANGE_CARD_GAP - RANGE_CARD_WIDTH >= 0
      ? { left: rect.left - RANGE_CARD_GAP - RANGE_CARD_WIDTH, top: rect.top + RANGE_CARD_GAP }
      : right + RANGE_CARD_GAP + RANGE_CARD_WIDTH <= width
        ? { left: right + RANGE_CARD_GAP, top: rect.top + RANGE_CARD_GAP }
        : {
            left: Math.max(0, Math.min(rect.left, width - RANGE_CARD_WIDTH)),
            top: below + cardHeight <= height ? below : rect.top + RANGE_CARD_GAP,
          };
  return (
    <>
      <div
        className="stock-chart-range-selection pointer-events-none absolute z-[1]"
        style={{ left: rect.left, top: offsetTop + rect.top, width: rect.width, height: rect.height }}
        aria-hidden
      />
      {card && (
        <div
          ref={cardRef}
          role="dialog"
          aria-label={`${card.title} ${card.span}`}
          className="surface-card glass-panel absolute z-[5] rounded-md px-3 py-2.5 text-xs text-popover-foreground"
          style={{ left: placement.left, top: offsetTop + placement.top, width: RANGE_CARD_WIDTH }}
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className="mb-2 flex items-center gap-2">
            <span className="font-semibold text-foreground">{card.title}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground tabular-nums">{card.span}</span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={closeLabel}
              title={closeLabel}
              onClick={onClose}
            >
              <IconX aria-hidden />
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 tabular-nums">
            {card.items.map((item) => (
              <div key={item.label} className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">{item.label}</span>
                <span className={item.className}>{item.value}</span>
              </div>
            ))}
            {card.candleCounts && (
              <>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">{t("stockChart.rangeStats.upDown")}</span>
                  <span>
                    <span className="text-market-up">{card.candleCounts.up}</span>
                    <span className="text-muted-foreground"> / </span>
                    <span className="text-market-down">{card.candleCounts.down}</span>
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">{t("stockChart.rangeStats.flat")}</span>
                  <span className="text-foreground">{card.candleCounts.flat}</span>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
