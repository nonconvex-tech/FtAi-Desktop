import {
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from "react";
import { Button, MarkdownView, useOpenInApp } from '@ftai/plugin-sdk/app'
import { useAccount } from '@ftai/plugin-sdk-internal/app'
import {
  STOCK_NEWS_FEED_PAGE_SIZE,
  WatchlistError,
  type StockNewsFeedItem,
} from "../services/watchlist-api.ts";
import { formatWatchlistSymbol } from "../lib/watchlist-symbol.ts";
import {
  isSignedInAccount,
  useEnvironment,
  useMessages,
  useRuntimeSelector,
} from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { Skeleton, Spinner } from "./status.tsx";

/** 页签切回时，首页加载已超过这么久就重新取：面板常驻挂载（隐藏而不卸载），不刷新的话会一直停在打开详情时的内容。 */
const NEWS_FEED_STALE_MS = 5 * 60_000;

/** 分页和首屏共用本次标的的控制器；换股/账号/连接与离页同时作废，已加载条目不会被续载错误清空。 */
export function NewsFeed({
  symbol,
  name,
  visible,
  className = "",
  ...html
}: { symbol: string; name: string; visible: boolean } & ComponentPropsWithoutRef<"section">) {
  const { api, logger } = useEnvironment(),
    { t, d } = useMessages(),
    // 只看主体与连接：资讯流自己翻页，不跟报价批次与轮询节拍重渲染。
    state = useRuntimeSelector(
      (value) => ({
        account: value.account,
        generation: value.generation,
        connected: value.connected,
      }),
      shallowEqual,
    ),
    openInApp = useOpenInApp(),
    { signIn } = useAccount();
  const [feed, setFeed] = useState({
    owner: "",
    items: [] as StockNewsFeedItem[],
    status: "loading",
    more: "idle",
    hasMore: false,
  });
  const [expanded, setExpanded] = useState<string | null>(null),
    [retry, setRetry] = useState(0);
  const root = useRef<HTMLDivElement>(null),
    sentinel = useRef<HTMLDivElement>(null),
    loadNext = useRef<() => void>(() => {}),
    loadedAt = useRef(0),
    // 过期重取时记下当时的列表：同一 owner 的重取不清空列表，失败时旧条目照常可看、可续载；换股等仍按首屏加载。
    refreshFrom = useRef<{ owner: string; items: StockNewsFeedItem[]; hasMore: boolean } | null>(null);
  const signedIn = isSignedInAccount(state.account);
  const owner = [symbol, state.account, state.generation].join("|"),
    active = state.connected && signedIn;
  useEffect(() => {
    const controller = new AbortController();
    const refresh = refreshFrom.current?.owner === owner ? refreshFrom.current : null;
    refreshFrom.current = null;
    let alive = true,
      loading = false,
      items: StockNewsFeedItem[] = refresh?.items ?? [],
      hasMore = refresh?.hasMore ?? false;
    if (!refresh) setExpanded(null);
    // 个股 AI 资讯解读由服务端校验账号权益：未登录时不发请求，直接展示登录提示而非无限骨架屏。
    if (!signedIn) {
      setFeed({ owner, items, status: "unauthorized", more: "idle", hasMore });
      return () => {
        alive = false;
        controller.abort();
        loadNext.current = () => {};
      };
    }
    if (!refresh)
      setFeed({ owner, items, status: "loading", more: "idle", hasMore });
    const load = async (more: boolean) => {
      if (!active || !alive || loading || (more && !hasMore)) return;
      loading = true;
      if (more) setFeed((value) => ({ ...value, more: "loading" }));
      try {
        const page = await api.fetchStockNewsFeed(
          symbol,
          more ? items.at(-1)?.cursor ?? null : null,
          controller.signal,
        );
        if (!alive || controller.signal.aborted) return;
        items = more ? items.concat(page) : page;
        if (!more) loadedAt.current = Date.now();
        hasMore = page.length === STOCK_NEWS_FEED_PAGE_SIZE;
        setFeed({
          owner,
          items,
          status: items.length ? "ready" : "empty",
          more: "idle",
          hasMore,
        });
      } catch (error) {
        if (!alive || controller.signal.aborted) return;
        // 过期重取失败：旧条目还能看，只记日志，下次切回页签再试。
        if (refresh && !more) {
          loadedAt.current = Date.now();
          logger.warn("news feed refresh failed", { error });
          return;
        }
        setFeed((value) => ({
          ...value,
          ...(more
            ? { more: "error" }
            : {
                status:
                  error instanceof WatchlistError &&
                  error.kind === "unauthorized"
                    ? "unauthorized"
                    : "error",
              }),
        }));
      } finally {
        loading = false;
      }
    };
    loadNext.current = () => {
      void load(true);
    };
    void load(false);
    return () => {
      alive = false;
      controller.abort();
      loadNext.current = () => {};
    };
  }, [owner, retry, active, signedIn]);
  // 只在切回页签时判断是否过期；一直停在资讯页签上不会自动刷新。
  useEffect(() => {
    if (visible && loadedAt.current && Date.now() - loadedAt.current >= NEWS_FEED_STALE_MS) {
      loadedAt.current = 0;
      refreshFrom.current = { owner, items: feed.items, hasMore: feed.hasMore };
      setRetry((n) => n + 1);
    }
  }, [visible]);
  useEffect(() => {
    if (
      !sentinel.current ||
      !root.current ||
      feed.owner !== owner ||
      feed.status !== "ready" ||
      feed.more !== "idle" ||
      !feed.hasMore
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadNext.current();
      },
      { root: root.current, rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [feed, owner]);
  const status = feed.owner === owner ? feed.status : "loading";
  function open(url: string) {
    void openInApp(url).catch((error) =>
      logger.warn("link not opened", { error }),
    );
  }
  return (
    <section
      {...html}
      role="region"
      aria-label={t("detail.news.label", {
        name,
        symbol: formatWatchlistSymbol(symbol),
      })}
      className={"flex min-h-0 flex-1 flex-col " + className}
    >
      <div
        ref={root}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-2"
      >
        {/* 空态、未登录与出错的提示补 pl-2，与分红面板（px-2）同宽居中，切换 Tab 时位置不跳。 */}
        {status === "loading" ? (
          <Skeleton rows={8} className="px-1.5 py-2" />
        ) : status === "unauthorized" ? (
          <div
            role="status"
            className="flex flex-col items-center gap-2 py-4 pl-2 text-center text-xs text-muted-foreground"
          >
            <p>{t("detail.news.loginRequired")}</p>
            {typeof signIn === "function" && (
              <Button variant="outline" size="xs" onClick={signIn}>
                {t("detail.news.signIn")}
              </Button>
            )}
          </div>
        ) : status === "error" ? (
          <div role="alert" className="flex flex-col items-center py-4 pl-2">
            <p className="text-xs text-destructive">{t("detail.error")}</p>
            <Button
              variant="outline"
              size="xs"
              className="mt-2"
              onClick={() => setRetry((n) => n + 1)}
            >
              {t("detail.retry")}
            </Button>
          </div>
        ) : status === "empty" ? (
          <div className="py-4 pl-2 text-center text-xs text-muted-foreground">
            {t("detail.empty")}
          </div>
        ) : (
          <>
            <ul className="flex flex-col divide-y divide-border-subtle">
              {feed.items.map((item) => {
                const date = new Date(item.date_time);
                return (
                  <li
                    key={item.id}
                    className={
                      "cursor-pointer px-1.5 py-2 hover:bg-accent/60 " +
                      (expanded === item.id ? "bg-accent/40" : "")
                    }
                    onClick={(event) => {
                      if (
                        (event.target as Element).closest("[data-news-summary]")
                      )
                        return;
                      const selection = window.getSelection();
                      if (
                        selection &&
                        !selection.isCollapsed &&
                        selection.containsNode(event.currentTarget, true)
                      )
                        return;
                      setExpanded(expanded === item.id ? null : item.id);
                    }}
                  >
                    <time
                      dateTime={item.date_time}
                      className="block text-2xs font-semibold leading-4 tabular-nums text-foreground"
                    >
                      {Number.isNaN(date.getTime())
                        ? item.date_time
                        : d(date, {
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                            hour12: false,
                            timeZone: "Asia/Shanghai",
                          })}
                    </time>
                    <button
                      type="button"
                      className={
                        "mt-0.5 block w-full rounded-sm text-left text-xs leading-5 soft-ring focus-visible:soft-ring-active " +
                        (expanded === item.id ? "font-medium" : "line-clamp-3")
                      }
                      aria-expanded={expanded === item.id}
                    >
                      {item.data.title}
                    </button>
                    {expanded === item.id && (
                      <div data-news-summary className="cursor-auto pt-1.5">
                        <MarkdownView
                          className="watchlist-news-summary"
                          source={item.data.summary}
                          allowRemoteImages
                        />
                        {item.data.source_urls[0] && (
                          <Button
                            variant="link"
                            size="2xs"
                            className="mt-1 h-auto px-0 text-2xs text-muted-foreground"
                            onClick={(event) => {
                              event.stopPropagation();
                              open(item.data.source_urls[0]!);
                            }}
                          >
                            {t("detail.news.openSource")}
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div ref={sentinel} className="h-px w-full" aria-hidden="true" />
            {feed.more === "loading" ? (
              <Spinner
                label={t("detail.loading")}
                className="justify-center py-2 text-2xs"
              />
            ) : feed.more === "error" ? (
              <div
                role="alert"
                className="flex items-center justify-center gap-2 py-2"
              >
                <span className="text-2xs text-destructive">
                  {t("detail.news.loadMoreError")}
                </span>
                <Button
                  size="2xs"
                  variant="outline"
                  onClick={() => loadNext.current()}
                >
                  {t("detail.retry")}
                </Button>
              </div>
            ) : !feed.hasMore &&
              feed.items.length > STOCK_NEWS_FEED_PAGE_SIZE ? (
              // 只有翻过页才提示到底，首屏不足一页时不添噪音。
              <div className="py-2 text-center text-2xs text-muted-foreground">
                {t("detail.news.end")}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
