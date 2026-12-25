import { createStore } from "zustand/vanilla";
import { AiQuotaError, type AiQuotaErrorCode } from "@/services/ai-quota-usage";
import type { fetchCreditRecords } from "@/services/ai-quota.service";
import type { CreditRecord } from "@/services/credit-records";
import type { CreditDirection, CreditSource } from "@/types/host/ftai-account";

/** 使用记录显示最近多少天，含今天。 */
export const CREDIT_RECORDS_DAYS = 30;
const PAGE_SIZE = 20;
const DAY_MS = 86_400_000;
/** 服务端账本按北京时间划分自然日，那里没有夏令时。 */
const LEDGER_OFFSET_MS = 8 * 3_600_000;

export type CreditDirectionFilter = CreditDirection | "all";
export type CreditSourceFilter = CreditSource | "all";

/** 最近 {@link CREDIT_RECORDS_DAYS} 个北京时间自然日，到此刻为止。 */
export function recentCreditRange(now: number): { start: string; end: string } {
  const today = Math.floor((now + LEDGER_OFFSET_MS) / DAY_MS) * DAY_MS - LEDGER_OFFSET_MS;
  return {
    start: new Date(today - (CREDIT_RECORDS_DAYS - 1) * DAY_MS).toISOString(),
    end: new Date(now).toISOString(),
  };
}

/**
 * 使用记录页的读取器：每次打开页面、每个登录主体各建一个，离开时 `dispose`，迟到的响应随之作废。
 * 时间范围在读第一页时定下，后面各页沿用：翻页期间新产生的记录不会把后面的内容往后挤。
 */
export function createCreditRecords(load: typeof fetchCreditRecords) {
  const store = createStore(() => ({
    direction: "expense" as CreditDirectionFilter,
    /** 只在看消耗时生效：到账不属于任何渠道。 */
    source: "all" as CreditSourceFilter,
    /** null 表示第一页还没读到。 */
    records: null as CreditRecord[] | null,
    hasMore: false,
    loading: false,
    error: null as AiQuotaErrorCode | null,
  }));
  let request: AbortController | undefined,
    range: ReturnType<typeof recentCreditRange>,
    loaded = 0;

  async function read(page: number) {
    request?.abort();
    const current = new AbortController(),
      { direction, source } = store.getState();
    request = current;
    store.setState({ loading: true, error: null });
    try {
      const result = await load(
        {
          ...(direction !== "all" && { direction }),
          ...(direction === "expense" && source !== "all" && { source }),
          page,
          pageSize: PAGE_SIZE,
          ...range,
        },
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
  function reload() {
    range = recentCreditRange(Date.now());
    store.setState({ records: null, hasMore: false });
    return read(1);
  }
  return {
    store,
    reload,
    async loadMore() {
      const { records, hasMore, loading } = store.getState();
      if (records && hasMore && !loading) await read(loaded + 1);
    },
    setDirection(direction: CreditDirectionFilter) {
      store.setState({ direction });
      return reload();
    },
    setSource(source: CreditSourceFilter) {
      store.setState({ source });
      return reload();
    },
    dispose() {
      request?.abort();
      request = undefined;
    },
  };
}
export type CreditRecordsReader = ReturnType<typeof createCreditRecords>;
