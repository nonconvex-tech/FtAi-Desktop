import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { IconChevronDown, IconHelpCircle, IconLoader2 } from "@tabler/icons-react";
import type { StockChartProps } from "@ftai/plugin-sdk/app";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { logger } from "@/lib/logger";
import { ReactErrorBoundary } from "@/lib/react-error-boundary";
import { STOCK_CANDLE_RANGES } from "@/lib/stock-chart-data";
import {
  createStockChartController,
  type StockChartMarkPopover,
} from "@/components/shared/stock-chart/controller";
import { createKLineChartController } from "@/components/shared/stock-chart/klinecharts/controller";
import type { StockChartView } from "@/components/shared/stock-chart/model";
import type { IndicatorInfoKey } from "@/components/shared/stock-chart/types";
import { Button } from "../ui/Button";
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

/**
 * 单个图表出错（如 echarts 对某组行情的轴范围断言失败）只替换这一格，不冒到根边界把整个应用换成启动失败页。
 * 行情换代（series 换了引用）时重试一次，盘中新数据可能已经能正常画。
 */
export function StockChart(props: StockChartProps) {
  const { t } = useCoreMessages();
  // KLineChart 只接管详情 K 线（含六宫格，那里是只读模式，见 klinecharts/controller.ts）；
  // 分时、列表小图、紧凑图等其余形态即使选了它也仍用 ECharts。
  const engine =
    props.engine === "klinecharts" &&
    props.series.kind === "candlesticks" &&
    props.detail &&
    props.fill &&
    !props.compact
      ? "klinecharts"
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
          className={`stock-chart-shell flex w-full items-center justify-center text-xs text-muted-foreground ${props.fill ? "h-full min-h-0 flex-1" : props.compact ? "h-6" : "h-50"}`}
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
  >();
  const callbacks = useRef(props);
  const infoTrigger = useRef<HTMLButtonElement | null>(null);
  const [view, setView] = useState<StockChartView | null>(null);
  const [infoKey, setInfoKey] = useState<IndicatorInfoKey | null>(null);
  const [markPopover, setMarkPopover] = useState<StockChartMarkPopover | null>(
    null,
  );
  const [range, setRange] = useState(props.candleRange ?? "recent60");
  // 回调只在提交后换代；中断的 render 不能把未提交 props 交给正在运行的图表。
  useLayoutEffect(() => {
    callbacks.current = props;
  });
  useLayoutEffect(() => {
    const createController =
      props.engine === "klinecharts"
        ? createKLineChartController
        : createStockChartController;
    const current = createController(
      props,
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
        onMarkPopover: setMarkPopover,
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
    current?.update(props, { t, locale: locale() });
    if (current) setRange(current.range());
    current?.syncHeaders();
  });
  const showRange =
    view?.showCandleRange ??
    (props.detail && !props.compact && props.series.kind === "candlesticks");
  const showRangeMenu = showRange && props.candleRangeMenu !== false;
  const keyboardEnabled = view?.keyboardEnabled ?? false;
  const infoName = (key: IndicatorInfoKey) =>
    t(`stockChart.indicatorInfo.items.${key}.name`);
  function help(key: IndicatorInfoKey) {
    const label = t("stockChart.indicatorInfo.open", { name: infoName(key) });
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="pointer-events-auto inline-flex self-center">
            <Button
              variant="ghost"
              size="icon-2xs"
              className="!size-3 !rounded-sm shrink-0 text-muted-foreground [&_svg]:!size-2.5"
              aria-label={label}
              onClick={(event) => {
                event.stopPropagation();
                infoTrigger.current = event.currentTarget;
                setInfoKey(key);
              }}
            >
              <IconHelpCircle aria-hidden />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <div
      ref={shell}
      className={`stock-chart-shell w-full ${view?.chartHeightClass ?? (props.fill ? "h-full min-h-0 flex-1" : props.compact ? "h-6" : "h-50")} ${props.fill ? "flex min-h-0 flex-col" : ""} ${keyboardEnabled ? "soft-ring focus-visible:soft-ring-active" : ""}`}
      role={showRange ? "group" : "img"}
      aria-label={
        keyboardEnabled
          ? t("stockChart.keyboardLabel", { description: props.description })
          : props.description
      }
      tabIndex={keyboardEnabled ? 0 : undefined}
      aria-keyshortcuts={
        keyboardEnabled
          ? "ArrowUp ArrowDown ArrowLeft ArrowRight Escape"
          : undefined
      }
      onKeyDown={(event) => {
        // React 事件穿过 Portal 冒泡：说明弹窗里的按键不能驱动背后的图表。
        if (event.currentTarget.contains(event.target as Node))
          controller.current?.keydown(event.nativeEvent);
      }}
    >
      {view?.showDetailEmpty && (
        <>
          <h3
            className={`flex shrink-0 items-baseline gap-x-1 overflow-hidden whitespace-nowrap text-2xs leading-4 tabular-nums ${showRangeMenu ? "pr-6" : ""}`}
            style={{ paddingLeft: view.plotLeft }}
          >
            <span className="font-semibold text-foreground">
              {props.detailName || props.description}
            </span>
            {props.detailPeriod && (
              <span className="text-market-up">{props.detailPeriod}</span>
            )}
            {props.detailAdjust && (
              <span className="text-market-up">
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
          className={`stock-chart-detail-header shrink-0 overflow-hidden ${showRangeMenu ? "pr-6" : ""}`}
          style={{ paddingLeft: view.plotLeft }}
        >
          {view.detailHeader.rows.map((row, rowIndex) => (
            <div
              key={rowIndex}
              className={`flex items-baseline gap-x-1 text-2xs leading-4 tabular-nums ${row.wrap ? "stock-chart-indicator-header" : "stock-chart-detail-header__row"}`}
            >
              {row.items.map((item, index) => (
                <span
                  key={index}
                  className={`stock-chart-detail-header__item shrink-0 ${item.className ?? ""}`}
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
              {rowIndex === 1 &&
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
                size="icon-2xs"
                className="text-muted-foreground"
                aria-label={t("stockChart.candleRange.label")}
                title={t("stockChart.candleRange.label")}
              >
                <IconChevronDown className="size-3.5" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[90px] min-w-0">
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
                    className="px-2 [&>span]:hidden"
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
          className="stock-chart-detail-pane-header stock-chart-detail-header__row pointer-events-none absolute right-14 z-[1] flex items-baseline gap-x-1 text-2xs leading-4 tabular-nums"
          style={{ top: view.detailVolumeHeader.top, left: view.plotLeft }}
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
          className="stock-chart-detail-pane-header stock-chart-indicator-header pointer-events-none absolute right-14 z-[1] flex items-baseline gap-x-1 text-2xs leading-4 tabular-nums"
          style={{ top: pane.top, left: view.plotLeft }}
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
            <IconLoader2
              className="size-5 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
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
            style={{ left: view.plotLeft + 4 }}
          >
            <IconLoader2
              className="size-3.5 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
            <span className="sr-only">
              {t("stockChart.loadingEarlierCandles")}
            </span>
          </div>
        )}
      {/* 标记浮层：标题是那根 K 线的日期，每个事件一节（事件色方块 + 标题，链接靠右），下面是名称/值行。
          尺寸见 .stock-chart-mark-popover。 */}
      {markPopover && (
        <div
          role="tooltip"
          className={`stock-tooltip stock-chart-mark-popover surface-card glass-panel absolute z-[2] rounded-md text-xs text-popover-foreground ${markPopover.flipX ? "-translate-x-full" : ""} ${markPopover.flipY ? "-translate-y-full" : ""}`}
          style={{
            left: markPopover.left + (markPopover.flipX ? -10 : 10),
            top: markPopover.top + (markPopover.flipY ? 10 : -10),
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
                  className="size-2 shrink-0 rounded-[2px] bg-market-event"
                  aria-hidden
                />
                <span className="font-medium text-foreground">
                  {mark.title}
                </span>
                {mark.link && (
                  <Button
                    variant="link"
                    size="2xs"
                    className="ml-auto h-auto px-0 text-xs"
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
      <div
        ref={container}
        className={`stock-chart min-h-0 w-full ${props.fill ? "min-h-0 flex-1" : "h-full"} ${view?.showDetailEmpty ? "invisible" : ""}`}
      />
      <Dialog
        open={infoKey !== null}
        onOpenChange={(open) => {
          if (!open) setInfoKey(null);
        }}
      >
        <DialogContent
          className="max-h-[min(80vh,42rem)] max-w-xl overflow-y-auto"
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
