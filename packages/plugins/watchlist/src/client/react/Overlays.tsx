import { useEffect, useState, useSyncExternalStore } from "react";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchInput,
} from "@ftai/plugin-sdk/app";
import {
  IconArrowsExchange,
  IconChevronDown,
  IconEye,
  IconEyeOff,
  IconX,
} from "@tabler/icons-react";
import {
  COMMON_INDICES,
  moveOverlay,
  OVERLAY_LIMIT,
  overlayStore,
  placeOverlay,
  resolveOverlays,
  updateOverlay,
  type OverlayItem,
  type OverlayKind,
  type OverlayScope,
} from "../lib/chart-overlays.ts";
import { formatWatchlistSymbol } from "../lib/watchlist-symbol.ts";
import type { SecuritySearchItem } from "../services/watchlist-api.ts";
import type { StockInterval } from "@ftai/market-data";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";

const SCOPES: readonly OverlayScope[] = ["stock", "all"],
  ALL_ONLY: readonly OverlayScope[] = ["all"];
const OVERLAY_STYLES = ["line", "candle"] as const;

/**
 * 图表工具栏的「叠加」（详情、列表底部、分栏与六宫格共用）：搜索或从常用指数里挑品种，加入时选进「本股」或「全部股票」，之后可互相挪、隐藏、移除。
 * 列表存本机（见 chart-overlays.ts），图表那边读同一份。
 */
export function OverlayMenu({
  symbol,
  kind,
  size = "2xs",
}: {
  /** 主股；不传时（六宫格的工具栏）只管「全部股票」那一套。 */
  symbol?: string | undefined;
  kind: OverlayKind;
  size?: "3xs" | "2xs";
}) {
  const { t } = useMessages(),
    { api } = useEnvironment(),
    state = useSyncExternalStore(overlayStore.subscribe, overlayStore.getSnapshot),
    [query, setQuery] = useState(""),
    [results, setResults] = useState<{ query: string; items: SecuritySearchItem[] | null }>({ query: "", items: [] });
  const trimmed = query.trim();
  useEffect(() => {
    if (!trimmed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.searchSecurities(trimmed, controller.signal).then(
        (items) => setResults({ query: trimmed, items }),
        () => {
          if (!controller.signal.aborted) setResults({ query: trimmed, items: null });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, trimmed]);
  const main = symbol ?? "",
    scopes = symbol ? SCOPES : ALL_ONLY;
  const resolved = resolveOverlays(state, kind, main);
  const lists = {
    stock: state[kind].stocks[main] ?? [],
    all: state[kind].all,
  } satisfies Record<OverlayScope, OverlayItem[]>;
  const scopeLabel = (scope: OverlayScope) => t(`overlays.scopes.${scope}`);
  const candidates: OverlayItem[] = trimmed
    ? results.query === trimmed
      ? (results.items ?? []).map((item) => ({ symbol: item.symbol, name: item.name }))
      : []
    : COMMON_INDICES.map((index) => ({ symbol: index.symbol, name: t(`overlays.indices.${index.key}`) }));
  // 主股自己不叠加，先滤掉；搜索结果只有主股时也按「没有匹配」提示。
  const shown = candidates.filter((item) => item.symbol !== main);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size={size}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("overlays.menu")}
        >
          {resolved.length ? t("overlays.labelCount", { count: resolved.length }) : t("overlays.label")}
          <IconChevronDown className="size-3 opacity-60" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={4}
        collisionPadding={16}
        className="z-[60] flex w-[20rem] max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-xl p-3 !animate-none"
        aria-label={t("overlays.menu")}
      >
        <section className="flex min-w-0 flex-col gap-1.5">
          <SearchInput
            variant="surface"
            size="sm"
            value={query}
            placeholder={t("overlays.search")}
            aria-label={t("overlays.search")}
            clearLabel={t("overlays.clearSearch")}
            onValueChange={setQuery}
          />
          {!trimmed && <h4 className="text-2xs text-muted-foreground">{t("overlays.common")}</h4>}
          <ul className="flex max-h-48 flex-col overflow-y-auto">
            {shown.map((item) => (
              <li key={item.symbol} className="flex h-7 items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {formatWatchlistSymbol(item.symbol)}
                </span>
                {scopes.map((scope) => (
                  <Button
                    key={scope}
                    size="3xs"
                    variant="outline"
                    aria-label={t("overlays.add", { name: item.name, scope: scopeLabel(scope) })}
                    onClick={() =>
                      overlayStore.update((value) => placeOverlay(value, kind, main, scope, item))
                    }
                  >
                    {scopeLabel(scope)}
                  </Button>
                ))}
              </li>
            ))}
          </ul>
          {trimmed && results.query === trimmed && (
            results.items === null ? (
              <p role="alert" className="text-xs text-destructive">{t("overlays.searchFailed")}</p>
            ) : (
              !shown.length && <p className="text-xs text-muted-foreground">{t("overlays.noResults")}</p>
            )
          )}
        </section>
        {scopes.map((scope) => (
          <section key={scope} className="flex min-w-0 flex-col gap-1 border-t border-border-subtle pt-2">
            <h4 className="flex text-2xs text-muted-foreground">
              <span className="flex-1">{scopeLabel(scope)}</span>
              <span className="tabular-nums">
                {t("overlays.count", { count: lists[scope].length, limit: OVERLAY_LIMIT })}
              </span>
            </h4>
            {lists[scope].length === 0 && <p className="text-xs text-muted-foreground">{t("overlays.empty")}</p>}
            {lists[scope].map((item) => {
              const color = resolved.findIndex((entry) => entry.symbol === item.symbol);
              const other = scope === "stock" ? "all" : "stock";
              const update = (change: (item: OverlayItem) => OverlayItem | null) =>
                overlayStore.update((value) => updateOverlay(value, kind, main, scope, item.symbol, change));
              return (
                <div key={item.symbol} className="flex h-7 items-center gap-1.5 text-xs">
                  <span
                    aria-hidden="true"
                    className="h-0.5 w-3 shrink-0 rounded-full"
                    style={{ background: color >= 0 ? `var(--market-overlay-${color + 1})` : "transparent" }}
                  />
                  <span className={`min-w-0 flex-1 truncate ${item.hidden ? "text-muted-foreground" : ""}`}>
                    {item.name}
                  </span>
                  <Button
                    size="icon-2xs"
                    variant="ghost"
                    aria-label={t(item.hidden ? "overlays.show" : "overlays.hide", { name: item.name })}
                    onClick={() => update((value) => ({ ...value, hidden: !value.hidden }))}
                  >
                    {item.hidden ? <IconEyeOff className="size-3.5" /> : <IconEye className="size-3.5" />}
                  </Button>
                  {symbol && (
                    <Button
                      size="icon-2xs"
                      variant="ghost"
                      aria-label={t("overlays.move", { name: item.name, scope: scopeLabel(other) })}
                      onClick={() => overlayStore.update((value) => moveOverlay(value, kind, symbol, scope, item))}
                    >
                      <IconArrowsExchange className="size-3.5" />
                    </Button>
                  )}
                  <Button
                    size="icon-2xs"
                    variant="ghost"
                    aria-label={t("overlays.remove", { name: item.name })}
                    onClick={() => update(() => null)}
                  >
                    <IconX className="size-3.5" />
                  </Button>
                </div>
              );
            })}
          </section>
        ))}
        {kind === "kline" && (
          <section
            role="radiogroup"
            aria-label={t("overlays.style.label")}
            className="flex items-center gap-1 border-t border-border-subtle pt-2 text-xs"
          >
            <span className="flex-1 text-muted-foreground">{t("overlays.style.label")}</span>
            {OVERLAY_STYLES.map((style) => (
              <Button
                key={style}
                role="radio"
                size="3xs"
                variant={(state.style ?? "line") === style ? "secondary" : "ghost"}
                aria-checked={(state.style ?? "line") === style}
                onClick={() => overlayStore.update((value) => ({ ...value, style }))}
              >
                {t(`overlays.style.${style}`)}
              </Button>
            ))}
          </section>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * 列表底部、分栏与六宫格工具栏里的「叠加」：K 线只在 ECharts 基座下画叠加，别的基座不给入口（同详情）；分时总是 ECharts。
 * 不传主股时只管「全部股票」。
 */
export function ChartOverlayMenu({ symbol, interval }: { symbol?: string | undefined; interval: StockInterval }) {
  const engine = useRuntimeSelector((state) => state.chartEngine);
  if (interval !== "intraday" && engine !== "echarts") return null;
  return <OverlayMenu symbol={symbol} kind={interval === "intraday" ? "intraday" : "kline"} />;
}
