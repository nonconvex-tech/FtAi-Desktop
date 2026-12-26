import { createStore } from "zustand/vanilla";
import { resolveDateRange, type DateRange } from "@/lib/date-range";
import { AiQuotaError, type AiQuotaErrorCode } from "@/services/ai-quota-usage";
import type { CreditOverview, CreditRecord } from "@/services/credit-records";
import type { CreditDirection, CreditSource } from "@/types/host/ftai-account";
import type { PersonalSettingsServices } from "./personal-settings";

const PAGE_SIZE = 20;

export type CreditDirectionFilter = CreditDirection | "all";
export type CreditSourceFilter = CreditSource | "all";

export interface CreditRecordsFilter {
  range: DateRange;
  direction: CreditDirectionFilter;
  /** 只在看消耗时生效：到账不属于任何渠道。 */
  source: CreditSourceFilter;
}

/**
 * 使用记录页的读取器：每次打开页面、每个登录主体各建一个，离开时 `dispose`，迟到的响应随之作废。
 * 时间范围在读第一页时定下，后面各页沿用：翻页期间新产生的记录不会把后面的内容往后挤。
 */
export function createCreditRecords(services: PersonalSettingsServices["creditRecords"]) {
  const store = createStore(() => ({
    range: "last30Days" as DateRange,
    direction: "expense" as CreditDirectionFilter,
    source: "all" as CreditSourceFilter,
    /** null 表示第一页还没读到。 */
    records: null as CreditRecord[] | null,
    hasMore: false,
    loading: false,
    error: null as AiQuotaErrorCode | null,
    /** 消耗合计：`failed` 时列表照常；只看到账时没有。 */
    overview: "loading" as CreditOverview | "loading" | "failed" | null,
  }));
  let request: AbortController | undefined,
    span: { start: string; end: string },
    loaded = 0;

  /** 看消耗时选的渠道；其他情况不按渠道筛。 */
  function sourceParam() {
    const { direction, source } = store.getState();
    return direction === "expense" && source !== "all" ? { source } : {};
  }
  async function read(page: number) {
    const current = request!,
      { direction } = store.getState();
    store.setState({ loading: true, error: null });
    try {
      const result = await services.page(
        { ...(direction !== "all" && { direction }), ...sourceParam(), page, pageSize: PAGE_SIZE, ...span },
        current.signal,
      );
      if (request !== current) return;
      loaded = page;
      const previous = page === 1 ? [] : (store.getState().records ?? []),
        seen = new Set(previous.map((record) => record.id));
      store.setState({
        // 迟记进账本的调用仍可能插进已定的范围里，同一条会在下一页再出现一次。
        records: [...previous, ...result.records.filter((record) => !seen.has(record.id))],
        // 总数与内容对不上、读到空页时就此为止，否则「加载更多」永远点不完。
        hasMore: result.records.length > 0 && page * PAGE_SIZE < result.total,
        loading: false,
      });
    } catch (error) {
      if (request !== current) return;
      store.setState({
        loading: false,
        error: error instanceof AiQuotaError ? error.code : "unavailable",
      });
    }
  }
  async function readOverview() {
    const current = request!;
    const overview = await services.overview({ ...sourceParam(), ...span }, current.signal).catch(() => "failed" as const);
    if (request === current) store.setState({ overview });
  }
  async function reload() {
    request?.abort();
    request = new AbortController();
    const { range, direction } = store.getState(),
      { start, end } = resolveDateRange(range, Date.now()),
      income = direction === "income";
    span = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    store.setState({ records: null, hasMore: false, overview: income ? null : "loading" });
    await Promise.all([read(1), !income && readOverview()]);
  }
  return {
    store,
    reload,
    async loadMore() {
      const { records, hasMore, loading } = store.getState();
      if (records && hasMore && !loading) await read(loaded + 1);
    },
    /** 换筛选条件，按新条件从第一页重读。 */
    setFilter(filter: Partial<CreditRecordsFilter>) {
      store.setState(filter);
      return reload();
    },
    dispose() {
      request?.abort();
      request = undefined;
    },
  };
}
export type CreditRecordsReader = ReturnType<typeof createCreditRecords>;
