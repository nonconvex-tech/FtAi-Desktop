import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  Button,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  Popover,
  PopoverTrigger,
  PopoverContent,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  ContextMenuSeparator,
  stockChartOptions,
  useMessages as useAppMessages,
  type StockChartIndicator,
} from '@ftai/plugin-sdk/app'
import {
  IconAdjustmentsHorizontal,
  IconCheck,
  IconChevronDown,
  IconPlus,
  IconX,
} from "@tabler/icons-react";
import {
  fitOptionCount,
  OPTION_BAR_BUTTON_GAP,
  optionBarNaturalWidth,
  swapIntoView,
} from "../lib/watchlist-option-bar.ts";
import {
  CANDLE_OVERLAY_OPTIONS,
  type WatchlistChartSelection,
  type WatchlistChartSelectionGroup,
} from "../lib/chart-selection.ts";
import { formatWatchlistName } from "../lib/watchlist-symbol.ts";
import {
  findWatchlistItem,
  useEnvironment,
  useMaIndicators,
  useMessages,
  useRuntimeSelector,
} from "./context.tsx";
import { arrayEqual, useStoreSelector } from "./store-selector.ts";
import type { Environment } from "./context.tsx";
import {
  CANDLE_ADJUST_SELECTABLE,
  CANDLE_ADJUSTS,
  CHART_ENGINES,
  isChartEngine,
  CHART_STYLES,
  isChartStyle,
} from "./runtime.ts";
import { MarketSyncStatus } from "./MarketSyncStatus.tsx";
import { isPinnedTab } from "./ui-state.ts";

export function OptionBar({
  label,
  options,
  selected,
  onSelect,
  maxWidth,
  wrap,
  order,
  onOrder,
  onNatural,
  settings,
}: {
  label: string;
  options: readonly { value: string; label: string }[];
  selected: readonly string[];
  onSelect(value: string): void;
  maxWidth?: number | null | undefined;
  wrap?: boolean;
  order?: readonly string[] | undefined;
  onOrder?(order: string[]): void;
  onNatural?(width: number): void;
  /** 某个选项选中时紧跟在它后面的下拉箭头（如 MA 的均线设置），菜单内容由调用方给。 */
  settings?: { value: string; label: string; content: ReactNode } | undefined;
}) {
  const { t } = useMessages(),
    mirror = useRef<HTMLDivElement>(null),
    [count, setCount] = useState(options.length),
    latest = useRef(onNatural);
  useLayoutEffect(() => {
    latest.current = onNatural;
  });
  const ids = options.map((o) => o.value),
    valid =
      order?.length === ids.length && ids.every((id) => order.includes(id)),
    ordered = (valid ? order! : ids).flatMap(
      (id) => options.find((o) => o.value === id) ?? [],
    );
  // 设置箭头只在它跟着的选项选中时出现，量宽时一并算进去。
  const showSettings = !!settings && selected.includes(settings.value);
  const key =
    ordered.map((o) => o.value + o.label).join("|") + (showSettings ? "|settings" : "");
  useLayoutEffect(() => {
    const measure = () => {
      const children = Array.from(
          mirror.current?.children ?? [],
        ) as HTMLElement[],
        plus = children.pop()?.offsetWidth ?? 0,
        reserve = showSettings
          ? (children.pop()?.offsetWidth ?? 0) + OPTION_BAR_BUTTON_GAP
          : 0,
        widths = children.map((el) => el.offsetWidth);
      if (!widths.length || widths.some((width) => !width)) {
        setCount(options.length);
        return;
      }
      latest.current?.(optionBarNaturalWidth(widths) + reserve);
      setCount(
        wrap || maxWidth == null
          ? widths.length
          : fitOptionCount(widths, plus, maxWidth - reserve),
      );
    };
    const observer = new ResizeObserver(measure);
    if (mirror.current) observer.observe(mirror.current);
    measure();
    return () => observer.disconnect();
  }, [key, maxWidth, wrap]);
  const visible = ordered.slice(0, count),
    more = ordered.slice(count),
    moreSelected = more.some((o) => selected.includes(o.value));
  return (
    <div
      role="group"
      aria-label={label}
      className={
        "watchlist-option-bar relative flex w-fit items-center gap-0.5 p-0.5 " +
        (wrap ? "max-w-full flex-wrap rounded-xl" : "")
      }
      style={maxWidth == null ? undefined : { maxWidth }}
    >
      {visible.map((o) => (
        <Fragment key={o.value}>
          <Button
            size="3xs"
            variant={selected.includes(o.value) ? "secondary" : "ghost"}
            className={
              selected.includes(o.value) ? "watchlist-chart-pane-selected" : ""
            }
            aria-pressed={selected.includes(o.value)}
            onClick={() => onSelect(o.value)}
          >
            {o.label}
          </Button>
          {showSettings && settings.value === o.value && (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="3xs"
                      variant="ghost"
                      className="-ml-0.5 px-0.5"
                      aria-label={settings.label}
                    >
                      <IconChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="top" className="z-[70]">{settings.label}</TooltipContent>
              </Tooltip>
              {/* 指标面板（z-[60]）里也会出现这个箭头：菜单与提示要压在面板之上，否则被面板挡住。 */}
              <DropdownMenuContent side="top" align="start" className="z-[70] min-w-0">
                {settings.content}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </Fragment>
      ))}
      {!!more.length && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="3xs"
                    variant={moreSelected ? "secondary" : "ghost"}
                    className={
                      moreSelected ? "watchlist-chart-pane-selected" : ""
                    }
                    aria-label={t("detail.moreIndicators")}
                  >
                    <IconPlus />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="end"
                  className="flex min-w-0 flex-col gap-0.5 rounded-xl p-1"
                >
                  {more.map((o) => (
                    <DropdownMenuItem
                      key={o.value}
                      aria-pressed={selected.includes(o.value)}
                      className={
                        "h-6 justify-center rounded-full px-2.5 text-xs " +
                        (selected.includes(o.value)
                          ? "watchlist-chart-pane-selected"
                          : "")
                      }
                      onSelect={() => {
                        onOrder?.(
                          swapIntoView(
                            ordered.map((o) => o.value),
                            count,
                            o.value,
                            selected,
                          ),
                        );
                        onSelect(o.value);
                      }}
                    >
                      {o.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">
            {t("detail.moreIndicators")}
          </TooltipContent>
        </Tooltip>
      )}
      <div
        className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden"
        aria-hidden="true"
      >
        <div ref={mirror} className="flex w-max gap-0.5">
          {ordered.map((o) => (
            <Button key={o.value} size="3xs" tabIndex={-1} className="shrink-0">
              {o.label}
            </Button>
          ))}
          {showSettings && (
            <Button size="3xs" tabIndex={-1} className="-ml-0.5 shrink-0 px-0.5">
              <IconChevronDown />
            </Button>
          )}
          <Button size="3xs" tabIndex={-1} className="shrink-0">
            <IconPlus />
          </Button>
        </div>
      </div>
    </div>
  );
}
/**
 * MA 旁下拉箭头里的均线勾选：可选周期由应用给出，勾选结果是全局偏好。SDK 没有开放勾选菜单项，
 * 同 GroupPicker 用普通菜单项自画对勾；勾选时不关菜单，可以连着勾几条；只剩一条时不能取消。
 */
export function MaSettingsItems() {
  const { runtime } = useEnvironment(),
    selected = useMaIndicators();
  return stockChartOptions.maIndicators.map((indicator) => {
    const checked = selected.includes(indicator),
      last = checked && selected.length === 1;
    return (
      <DropdownMenuItem
        key={indicator}
        role="menuitemcheckbox"
        aria-checked={checked}
        disabled={last}
        className="pl-8"
        onSelect={(event) => {
          event.preventDefault();
          runtime.setMaIndicators(
            checked
              ? selected.filter((value) => value !== indicator)
              : stockChartOptions.maIndicators.filter(
                  (value) => value === indicator || selected.includes(value),
                ),
          );
        }}
      >
        <span className="absolute left-2 flex size-3.5 items-center justify-center">
          {checked && <IconCheck className="size-4" aria-hidden="true" />}
        </span>
        {indicator}
      </DropdownMenuItem>
    );
  });
}
/**
 * maSettings：主图叠加选中 MA 时在 MA 后面给出均线设置。六宫格与主分栏的四图是精简布局，固定画 MA5/10/20、不跟随勾选，它们共用的顶栏面板传 false。
 */
export function IndicatorPanel({
  selection,
  scope = "all",
  maSettings = true,
  onSelect,
}: {
  selection: WatchlistChartSelection;
  scope?: "all" | "intraday" | "kline";
  maSettings?: boolean;
  onSelect(group: WatchlistChartSelectionGroup, value: string): void;
}) {
  const { t } = useMessages();
  const groups = [
    {
      group: "overlay" as const,
      key: "detail.candleOverlays",
      options: CANDLE_OVERLAY_OPTIONS,
      show: scope !== "intraday",
    },
    {
      group: "candlePane" as const,
      key: "detail.candlePanes",
      options: stockChartOptions.candlePanes,
      show: scope !== "intraday",
    },
    {
      group: "intradayPane" as const,
      key: "detail.intradayPanes",
      options: stockChartOptions.intradayPanes,
      show: scope !== "kline",
    },
  ].filter((g) => g.show && g.options.length);
  const summary = groups
    .flatMap((g) =>
      selection[g.group] ? [t(g.key + ".options." + selection[g.group])] : [],
    )
    .join(" · ");
  if (!groups.length) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="2xs"
          className="watchlist-toolbar-indicator-button gap-1.5"
          aria-label={
            summary
              ? t("chartIndicators.triggerAria", { summary })
              : t("chartIndicators.menu")
          }
        >
          <IconAdjustmentsHorizontal className="size-3.5" />
          <span className="watchlist-toolbar-indicator-label max-w-40 truncate">
            {summary || t("chartIndicators.menu")}
          </span>
        </Button>
      </PopoverTrigger>
      {/* 层级高于其他浮层，间距 4、碰撞留白 16，开合不做动画（覆盖公共 PopoverContent 的动画类）。 */}
      <PopoverContent
        align="end"
        sideOffset={4}
        collisionPadding={16}
        className="z-[60] flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-xl p-3 !animate-none"
        aria-label={t("chartIndicators.menu")}
      >
        {groups.map((g) => (
          <section key={g.group} className="flex min-w-0 flex-col gap-1">
            <h4 className="text-2xs text-muted-foreground">
              {t(g.key + ".label")}
            </h4>
            <OptionBar
              wrap
              label={t(g.key + ".label")}
              options={g.options.map((value) => ({
                value,
                label: t(g.key + ".options." + value),
              }))}
              selected={selection[g.group] ? [selection[g.group]!] : []}
              settings={
                maSettings && g.group === "overlay"
                  ? {
                      value: "MA",
                      label: t("detail.candleOverlays.maSettings"),
                      content: <MaSettingsItems />,
                    }
                  : undefined
              }
              onSelect={(value) => onSelect(g.group, value)}
            />
          </section>
        ))}
      </PopoverContent>
    </Popover>
  );
}
/**
 * 详情 K 线的图表库选择器：全局一份，切换后各处详情 K 线当场换库重画。
 * 只放在 K 线的周期按钮旁；分时只有 ECharts 一种画法，调用方在分时下不渲染它。
 */
export function ChartEngineMenu({
  size = "2xs",
}: {
  size?: "3xs" | "2xs" | "xs";
}) {
  const { t } = useMessages(),
    { runtime } = useEnvironment(),
    chartEngine = useRuntimeSelector((state) => state.chartEngine);
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={size}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("detail.engine.label")}
          title={t("detail.engine.label")}
        >
          {t(`detail.engine.${chartEngine}`)}
          <IconChevronDown className="size-3 opacity-60" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-0">
        <DropdownMenuRadioGroup
          value={chartEngine}
          aria-label={t("detail.engine.label")}
          onValueChange={(value) => {
            if (isChartEngine(value) && value !== chartEngine)
              runtime.setChartEngine(value);
          }}
        >
          {CHART_ENGINES.map((engine) => (
            <DropdownMenuRadioItem key={engine} value={engine} className="py-1">
              {t(`detail.engine.${engine}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    {chartEngine === "lightweightCharts" && <ChartStyleMenu size={size} />}
    </>
  );
}
/** TradingView 基座的主图画法（K 线、空心、美国线、折线、面积、基线），全局一份；只跟在基座选择器后面出现。 */
function ChartStyleMenu({ size }: { size: "3xs" | "2xs" | "xs" }) {
  const { t } = useMessages(),
    { runtime } = useEnvironment(),
    chartStyle = useRuntimeSelector((state) => state.chartStyle);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={size}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("detail.chartStyle.label")}
          title={t("detail.chartStyle.label")}
        >
          {t(`detail.chartStyle.${chartStyle}`)}
          <IconChevronDown className="size-3 opacity-60" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-0">
        <DropdownMenuRadioGroup
          value={chartStyle}
          aria-label={t("detail.chartStyle.label")}
          onValueChange={(value) => {
            if (isChartStyle(value) && value !== chartStyle)
              runtime.setChartStyle(value);
          }}
        >
          {CHART_STYLES.map((style) => (
            <DropdownMenuRadioItem key={style} value={style} className="py-1">
              {t(`detail.chartStyle.${style}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
/**
 * K 线复权选择器：自选页各处（详情标签、各首页预设、市场页）的选择器读写同一份全局复权，
 * 在任何一处切换，所有 K 线、指标请求与 header 都跟着换口径。只放在 K 线的周期按钮旁；分时不复权，调用方在分时下不渲染它。
 * 复权选择暂不开放时整个不渲染，各处调用方不用分别判断。
 */
export function CandleAdjustMenu({
  size = "2xs",
}: {
  size?: "3xs" | "2xs" | "xs";
}) {
  const { t } = useMessages(),
    { runtime } = useEnvironment(),
    candleAdjust = useRuntimeSelector((state) => state.candleAdjust);
  if (!CANDLE_ADJUST_SELECTABLE) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={size}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("detail.adjust.label")}
        >
          {t(`detail.adjust.${candleAdjust}`)}
          <IconChevronDown className="size-3 opacity-60" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-0">
        <DropdownMenuRadioGroup
          value={candleAdjust}
          aria-label={t("detail.adjust.label")}
          onValueChange={(value) => {
            // 菜单给回的是选中项的 value，只认列出的三种口径。
            const adjust = CANDLE_ADJUSTS.find((option) => option === value);
            if (adjust && adjust !== candleAdjust)
              runtime.setCandleAdjust(adjust);
          }}
        >
          {CANDLE_ADJUSTS.map((adjust) => (
            <DropdownMenuRadioItem key={adjust} value={adjust} className="py-1">
              {t(`detail.adjust.${adjust}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
const DRAG_TYPE = "application/x-ftai-watchlist-tab";
const sameNames = arrayEqual<string | null | undefined>();
export function createTabs(env: Environment) {
  return function Tabs() {
    const { ui, runtime } = env,
      state = useSyncExternalStore(ui.subscribe, ui.getSnapshot),
      { t } = useAppMessages(env.messages);
    const track = useRef<HTMLDivElement>(null),
      [dragged, setDragged] = useState<string | null>(null),
      [indicator, setIndicator] = useState<{
        id: string;
        side: "left" | "right";
      } | null>(null);
    // 常驻的「自选 / 市场」由左侧分段控件切换，标签条只放可关闭、可拖动的个股详情标签。
    // 常驻标签仍留在 ui.tabs 里，历史与 activate 的语义不变，只是不在标签条上渲染。
    const docs = state.tabs.filter((tab) => !isPinnedTab(tab.id)),
      modules = [
        { id: "home", label: t("tabs.mine") },
        { id: "market", label: t("market.tab") },
      ] as const;
    // 标签名优先用自选里的名称：只订阅这几只的名称，报价批次不让标签条重渲染。
    const names = useStoreSelector(
      runtime,
      (list) =>
        docs.map((tab) =>
          tab.kind === "detail"
            ? findWatchlistItem(list.items, tab.symbol)?.name
            : undefined,
        ),
      sameNames,
    );
    const label = (tab: (typeof state.tabs)[number]) =>
      tab.kind !== "detail"
        ? ""
        : formatWatchlistName(
            names[docs.indexOf(tab)] ?? tab.name,
            tab.symbol,
          );
    function over(event: DragEvent) {
      if (!dragged || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const target = (event.target as Element).closest<HTMLElement>(
          "[data-watchlist-tab-id]",
        ),
        id = target?.dataset.watchlistTabId;
      if (target && id) {
        const rect = target.getBoundingClientRect();
        // 常驻标签左缘不可插入，归到它右缘；落到常驻标签之间时由 ui.move 夹到其后。
        setIndicator({
          id,
          side:
            !isPinnedTab(id) && event.clientX < rect.left + rect.width / 2
              ? "left"
              : "right",
        });
      } else if (docs.length)
        setIndicator({ id: docs.at(-1)!.id, side: "right" });
    }
    useEffect(() => {
      const el = track.current;
      if (!el) return;
      const wheel = (event: WheelEvent) => {
        if (
          el.scrollWidth > el.clientWidth &&
          Math.abs(event.deltaY) > Math.abs(event.deltaX)
        ) {
          event.preventDefault();
          el.scrollLeft += event.deltaY;
        }
      };
      el.addEventListener("wheel", wheel, { passive: false });
      return () => el.removeEventListener("wheel", wheel);
      // 轨道只在有个股标签时渲染，出现或消失时要重新绑定滚轮。
    }, [docs.length > 0]);
    useEffect(() => {
      const el = track.current;
      if (!el) return;
      const activeTab = Array.from(
        el.querySelectorAll<HTMLElement>('[data-watchlist-tab-id]'),
      ).find((tab) => tab.dataset.watchlistTabId === state.active);
      activeTab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [docs.length, state.active]);
    return (
      <>
        {/* 分段控件与标签的外观刻意不同：胶囊轨道 + 浮起的选中段（复用设置页分段控件的 token）。
            打开个股时不显示选中段——位置由标签条上选中的个股标签表达，两处同时高亮会互相抢；点任一段回到对应列表页。 */}
        <div
          role="radiogroup"
          aria-label={t("tabs.modules")}
          className="settings-segmented window-no-drag shrink-0"
          style={{ width: "auto", padding: 2 }}
        >
          {modules.map((module) => {
            const selected = state.active === module.id;
            return (
              <button
                key={module.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={
                  "settings-segmented-item soft-ring focus-visible:soft-ring-active px-3 text-xs " +
                  (selected ? "is-selected" : "")
                }
                style={{ height: "calc(var(--tab-strip-height) - 4px)" }}
                onClick={() => ui.activate(module.id)}
              >
                {module.label}
              </button>
            );
          })}
        </div>
        {docs.length > 0 && (
          <div aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
        )}
        {docs.length > 0 && (
          <div
            ref={track}
            role="tablist"
            aria-label={t("tabs.label")}
            // 轨道按标签数收缩、整体退出拖窗（同右栏）：余下空白仍可拖窗，滚出去的标签不在标题栏上挖洞。
            className="tab-strip-track watchlist-tab-strip-track window-no-drag-clip"
            style={{
              maxWidth: `calc(${docs.length} * var(--tab-strip-max-width) + ${docs.length - 1} * var(--tab-strip-gap))`,
            }}
            onDragOver={over}
            onDragLeave={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              )
                setIndicator(null);
            }}
            onDrop={(event) => {
              if (!dragged || !indicator) return;
              event.preventDefault();
              const from = state.tabs.findIndex((t) => t.id === dragged),
                index =
                  state.tabs.findIndex((t) => t.id === indicator.id) +
                  (indicator.side === "right" ? 1 : 0);
              ui.move(dragged, from < index ? index - 1 : index);
              setIndicator(null);
            }}
          >
            {docs.map((tab) => {
              const index = state.tabs.indexOf(tab);
              return (
                <ContextMenu key={tab.id}>
                  <ContextMenuTrigger asChild>
                    <div
                      role="tab"
                      tabIndex={0}
                      draggable={!isPinnedTab(tab.id)}
                      aria-selected={tab.id === state.active}
                      data-watchlist-tab-id={tab.id}
                      className={
                        "tab-strip-tab soft-ring focus-visible:soft-ring-active group text-xs " +
                        (indicator?.id === tab.id
                          ? "drop-target-" + indicator.side
                          : "")
                      }
                      onClick={() => ui.activate(tab.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          ui.activate(tab.id);
                        }
                      }}
                      onAuxClick={(event) => {
                        if (event.button === 1) {
                          event.preventDefault();
                          ui.close(tab.id);
                        }
                      }}
                      onDragStart={(event) => {
                        setDragged(tab.id);
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData(DRAG_TYPE, tab.id);
                        ui.activate(tab.id);
                      }}
                      onDragEnd={() => {
                        setDragged(null);
                        setIndicator(null);
                      }}
                    >
                      <span className="min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_calc(100%-12px),transparent)]">
                        {label(tab)}
                      </span>
                      {!isPinnedTab(tab.id) && (
                        <button
                          type="button"
                          aria-label={t("tabs.close")}
                          className={
                            "tab-strip-close soft-ring focus-visible:soft-ring-active " +
                            (tab.id === state.active
                              ? "opacity-100"
                              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            ui.close(tab.id);
                          }}
                        >
                          <IconX className="size-3" />
                        </button>
                      )}
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent
                    className="min-w-44"
                    aria-label={t("tabs.menu.ariaLabel")}
                  >
                    {!isPinnedTab(tab.id) && (
                      <>
                        <ContextMenuItem onSelect={() => ui.close(tab.id)}>
                          {t("tabs.menu.close")}
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                      </>
                    )}
                    <ContextMenuItem
                      disabled={
                        !state.tabs.some(
                          (other) =>
                            other.id !== tab.id && !isPinnedTab(other.id),
                        )
                      }
                      onSelect={() => ui.closeOthers(tab.id)}
                    >
                      {t("tabs.menu.closeOthers")}
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={
                        !state.tabs
                          .slice(index + 1)
                          .some((other) => !isPinnedTab(other.id))
                      }
                      onSelect={() => ui.closeRight(tab.id)}
                    >
                      {t("tabs.menu.closeRight")}
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </div>
        )}
        <MarketSyncStatus env={env} />
      </>
    );
  };
}
