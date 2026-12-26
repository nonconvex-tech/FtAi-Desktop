import { describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import { formatFullCredits, formatSignedCredits } from "@/lib/credits";
import { AiQuotaError } from "@/services/ai-quota-usage";
import { parseCreditOverview, parseCreditRecords, type CreditRecord } from "@/services/credit-records";
import { createCreditRecords } from "@/stores/react/credit-records";

const expense = {
  id: "desktop:1",
  occurred_at: "2026-12-25T14:08:00+08:00",
  direction: "expense",
  credits: "-12.345",
  model: "deepseek-v4-flash",
  source: "desktop",
  api_key: null,
  input_tokens: 1200,
  cached_input_tokens: 1000,
  output_tokens: 56,
  chat_title: null,
  schedule_name: null,
  request_id: "req-1",
  deduction_breakdown: [
    { credit_group: "package", credits: "10" },
    { credit_group: "vip", credits: "0.345" },
    { credit_group: "addon", credits: "2" },
  ],
  income_type: null,
  credit_group: null,
  available_credits: null,
  expires_at: null,
};
const income = {
  ...expense,
  id: "income:1",
  direction: "income",
  credits: "4000",
  model: null,
  source: null,
  income_type: "subscription",
  credit_group: "package",
  available_credits: "0",
  expires_at: "2027-01-25T00:00:00+08:00",
};
const parseOne = (record: unknown) => parseCreditRecords({ list: [record], total: 1 }).records[0];

describe("解析额度记录", () => {
  it("消耗与到账各取自己的字段，时刻与小数精度不变", () => {
    expect(parseOne(expense)).toEqual({
      id: "desktop:1",
      direction: "expense",
      occurredAt: new Date("2026-12-25T06:08:00Z"),
      credits: new Decimal("-12.345"),
      model: "deepseek-v4-flash",
      source: "desktop",
      apiKeyName: null,
      subject: null,
      requestId: "req-1",
      inputTokens: 1200,
      cachedInputTokens: 1000,
      outputTokens: 56,
      // 认不出的分组略去
      deductions: [
        { group: "package", credits: new Decimal(10) },
        { group: "addon", credits: new Decimal(2) },
      ],
    });
    expect(parseOne(income)).toEqual({
      id: "income:1",
      direction: "income",
      occurredAt: new Date("2026-12-25T06:08:00Z"),
      credits: new Decimal(4000),
      type: "subscription",
      group: "package",
      available: new Decimal(0),
      expiresAt: new Date("2027-01-24T16:00:00Z"),
    });
  });

  it("定时任务名优先于对话标题，空白的不算", () => {
    expect(parseOne({ ...expense, chat_title: "周报", schedule_name: "每日早报" })).toMatchObject({
      subject: { kind: "schedule", name: "每日早报" },
    });
    expect(parseOne({ ...expense, chat_title: "周报", schedule_name: "  " })).toMatchObject({
      subject: { kind: "chat", name: "周报" },
    });
  });

  it("不认识的渠道、类型与分组留空，不影响其余记录", () => {
    expect(parseOne({ ...expense, source: "watch" })).toMatchObject({ source: null, model: "deepseek-v4-flash" });
    expect(parseOne({ ...income, income_type: "lottery", credit_group: "vip" })).toMatchObject({ type: null, group: null });
  });

  it.each([
    ["金额是数字", { ...expense, credits: -12 }],
    ["金额不是数", { ...expense, credits: "abc" }],
    ["剩余额度不是数", { ...income, available_credits: "abc" }],
    ["时间不合法", { ...expense, occurred_at: "yesterday" }],
    ["有效期不合法", { ...income, expires_at: "never" }],
    ["方向不认识", { ...expense, direction: "refund" }],
    ["没有 id", { ...expense, id: "" }],
    ["扣费明细的金额不是数", { ...expense, deduction_breakdown: [{ credit_group: "package", credits: "abc" }] }],
  ])("%s时整页不可用", (_, record) => {
    expect(() => parseOne(record)).toThrow(new AiQuotaError("unavailable"));
  });

  it.each([null, [], { list: [] }, { list: {}, total: 0 }, { list: [], total: -1 }])("响应形状不符时不可用：%j", (payload) => {
    expect(() => parseCreditRecords(payload)).toThrow(new AiQuotaError("unavailable"));
  });
});

describe("解析消耗合计", () => {
  it("取合计的金额与次数", () => {
    expect(parseCreditOverview({ summary: { credits: "3000.5", requests: 3 }, series: [] })).toEqual({
      credits: new Decimal("3000.5"),
      requests: 3,
    });
  });
  it.each([null, {}, { summary: { credits: 3, requests: 3 } }, { summary: { credits: "3", requests: "3" } }])("形状不符时不可用：%j", (payload) => {
    expect(() => parseCreditOverview(payload)).toThrow(new AiQuotaError("unavailable"));
  });
});

it("带方向的金额：两位小数，很小的消耗不显示成零", () => {
  const format = (value: string) => formatSignedCredits(new Decimal(value), "en-US");
  expect(["-1234.5", "4000", "-0.003", "-0.01", "0"].map(format)).toEqual(["−1,234.50", "+4,000.00", "−<0.01", "−0.01", "0.00"]);
});

it("完整精度的金额保留全部小数与方向", () => {
  const format = (value: string) => formatFullCredits(new Decimal(value), "en-US");
  expect(["-0.000000012", "4000", "-12345.678901234567", "0"].map(format)).toEqual(["−0.000000012", "+4,000.00", "−12,345.678901234567", "0.00"]);
});

describe("使用记录的读取", () => {
  /** 只关心列表时的读取器，合计读什么都行。 */
  const listReader = (page: unknown, overview: unknown = vi.fn(async () => ({ credits: new Decimal(0), requests: 0 }))) =>
    createCreditRecords({ page, overview } as Parameters<typeof createCreditRecords>[0]);
  const records = (...ids: string[]): CreditRecord[] => ids.map((id) => ({ ...(parseOne(expense) as CreditRecord), id }));
  const ids = (reader: ReturnType<typeof createCreditRecords>) => reader.store.getState().records?.map((record) => record.id);
  function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it("后面各页沿用第一页的时间范围，重复的记录只留一条", async () => {
    const load = vi.fn();
    load.mockResolvedValueOnce({ records: records("a", "b"), total: 21 });
    load.mockResolvedValueOnce({ records: records("b", "c"), total: 21 });
    const reader = listReader(load);
    await reader.reload();
    expect(reader.store.getState()).toMatchObject({ hasMore: true, loading: false });
    await reader.loadMore();
    expect(ids(reader)).toEqual(["a", "b", "c"]);
    expect(reader.store.getState().hasMore).toBe(false);
    const [first, second] = load.mock.calls.map(([query]) => query);
    expect(second).toEqual({ ...first, page: 2 });
  });

  it("读到空页就不再有下一页，哪怕总数还没到", async () => {
    const load = vi.fn();
    load.mockResolvedValueOnce({ records: records("a"), total: 100 });
    load.mockResolvedValueOnce({ records: [], total: 100 });
    const reader = listReader(load);
    await reader.reload();
    expect(reader.store.getState().hasMore).toBe(true);
    await reader.loadMore();
    expect(reader.store.getState().hasMore).toBe(false);
    expect(ids(reader)).toEqual(["a"]);
  });

  it("渠道只在看消耗时带上，切回来仍是原来选的", async () => {
    const load = vi.fn(async () => ({ records: [], total: 0 }));
    const reader = listReader(load);
    await reader.setFilter({ source: "api_key" });
    await reader.setFilter({ direction: "income" });
    await reader.setFilter({ direction: "all" });
    await reader.setFilter({ direction: "expense" });
    const sent = (load.mock.calls as unknown as [Record<string, unknown>][]).map(([{ direction, source }]) => ({ direction, source }));
    expect(sent).toEqual([
      { direction: "expense", source: "api_key" },
      { direction: "income", source: undefined },
      { direction: undefined, source: undefined },
      { direction: "expense", source: "api_key" },
    ]);
  });

  it("换筛选后，上一次的迟到响应不写进来", async () => {
    const slow = deferred<unknown>(),
      load = vi.fn();
    load.mockReturnValueOnce(slow.promise);
    load.mockResolvedValueOnce({ records: records("new"), total: 1 });
    const reader = listReader(load),
      first = reader.reload();
    await reader.setFilter({ direction: "income" });
    slow.resolve({ records: records("old"), total: 1 });
    await first;
    expect(ids(reader)).toEqual(["new"]);
  });

  it("加载更多失败时保留已有记录，再点仍读同一页", async () => {
    const load = vi.fn();
    load.mockResolvedValueOnce({ records: records("a"), total: 21 });
    load.mockRejectedValueOnce(new AiQuotaError("unauthorized"));
    load.mockResolvedValueOnce({ records: records("b"), total: 21 });
    const reader = listReader(load);
    await reader.reload();
    await reader.loadMore();
    expect(reader.store.getState()).toMatchObject({ error: "unauthorized", loading: false, hasMore: true });
    expect(ids(reader)).toEqual(["a"]);
    await reader.loadMore();
    expect(reader.store.getState().error).toBeNull();
    expect(ids(reader)).toEqual(["a", "b"]);
    expect(load.mock.calls[2][0].page).toBe(2);
  });

  it("离开页面后，迟到的响应与失败都不写进来", async () => {
    const pending = deferred<unknown>(),
      reader = listReader(vi.fn(() => pending.promise)),
      reading = reader.reload();
    reader.dispose();
    pending.reject(new Error("aborted"));
    await reading;
    expect(reader.store.getState()).toMatchObject({ records: null, error: null });
  });

  it("合计与列表用同一段时间和渠道；只看到账时不查也不显示", async () => {
    const page = vi.fn(async () => ({ records: [], total: 0 })),
      overview = vi.fn(async () => ({ credits: new Decimal(5), requests: 2 })),
      reader = listReader(page, overview);
    await reader.setFilter({ source: "desktop", range: "today" });
    const [[listed]] = page.mock.calls as unknown as [[Record<string, unknown>]];
    expect(overview).toHaveBeenCalledWith({ source: "desktop", start: listed.start, end: listed.end }, expect.anything());
    expect(reader.store.getState().overview).toEqual({ credits: new Decimal(5), requests: 2 });

    await reader.setFilter({ direction: "income" });
    expect(overview).toHaveBeenCalledTimes(1);
    expect(reader.store.getState().overview).toBeNull();
  });

  it("合计读不到时列表照常", async () => {
    const reader = listReader(
      vi.fn(async () => ({ records: records("a"), total: 1 })),
      vi.fn(async () => {
        throw new AiQuotaError("unavailable");
      }),
    );
    await reader.reload();
    expect(reader.store.getState()).toMatchObject({ overview: "failed", error: null });
    expect(ids(reader)).toEqual(["a"]);
  });
});
