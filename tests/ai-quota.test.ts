import { test, expect, vi } from "vitest";
import { AiQuotaError, parseAiQuotaUsage } from "@/services/ai-quota-usage.ts";
import { fetchAiQuotaUsage, fetchCreditOverview, fetchCreditRecords } from "@/services/ai-quota.service.ts";

/** 套餐与额度由 Rust 宿主的 ftai-account 取，这里桩掉宿主协议的请求。 */
const rustRequest = vi.hoisted(() => vi.fn());
vi.mock("@/services/rust/rust-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/rust/rust-client")>(),
  rustRequest,
}));
const { RustHostError } = await import("@/services/rust/rust-client");

function usageFixture(overrides: Record<string, unknown> = {}) {
  return {
    account_kind: "team_seat",
    window: {
      timezone: "+08:00",
      start_at: "2026-07-15T10:00:00+08:00",
      end_at: "2026-08-15T10:00:00+08:00",
    },
    summary: {
      request_count: 245,
      granted_credits: "4000.00",
      available_credits: "600.00",
      quota_status: "available",
    },
    ...overrides,
  };
}

function assertUnavailable(payload: unknown, hint: string) {
  let thrown: unknown;
  try {
    parseAiQuotaUsage(payload);
  } catch (error) {
    thrown = error;
  }
  expect(thrown, hint).toBeInstanceOf(AiQuotaError);
  expect((thrown as AiQuotaError).code, hint).toBe("unavailable");
}

test("成功响应按 Credits 与周期口径解析", () => {
  const usage = parseAiQuotaUsage(usageFixture());

  expect(usage.accountKind).toBe("team_seat");
  expect(usage.requestCount).toBe(245);
  expect(usage.grantedCredits.toFixed(2)).toBe("4000.00");
  expect(usage.availableCredits.toFixed(2)).toBe("600.00");
  expect(usage.exhausted).toBe(false);
  // 周期时刻带 +08:00 偏移，解析后必须仍指向同一绝对时刻。
  expect(usage.periodStart.toISOString()).toBe("2026-07-15T02:00:00.000Z");
  expect(usage.periodEnd.toISOString()).toBe("2026-08-15T02:00:00.000Z");
});

test("三类额度归属都被接受", () => {
  for (const kind of ["individual", "team_seat", "team_free"]) {
    expect(parseAiQuotaUsage(usageFixture({ account_kind: kind })).accountKind).toBe(kind);
  }
});

test("耗尽状态以服务端 quota_status 为准，不自行比较余额", () => {
  const exhausted = parseAiQuotaUsage(
    usageFixture({
      summary: {
        request_count: 12,
        granted_credits: "1000.00",
        available_credits: "0.00",
        quota_status: "exhausted",
      },
    }),
  );
  expect(exhausted.exhausted).toBe(true);

  // 余额为零但服务端仍称可用时不擅自改判：耗尽判定属于服务端口径。
  const stillAvailable = parseAiQuotaUsage(
    usageFixture({
      summary: {
        request_count: 12,
        granted_credits: "1000.00",
        available_credits: "0.00",
        quota_status: "available",
      },
    }),
  );
  expect(stillAvailable.exhausted).toBe(false);
});

test("未知的额度归属类型判为不可用", () => {
  assertUnavailable(usageFixture({ account_kind: "reseller" }), "未知 account_kind");
  assertUnavailable(usageFixture({ account_kind: null }), "account_kind 为 null");
});

test("周期缺失或时间无法解析时判为不可用", () => {
  assertUnavailable(
    usageFixture({ window: { timezone: "+08:00", start_at: "2026-07-15T10:00:00+08:00" } }),
    "缺少 end_at",
  );
  assertUnavailable(
    usageFixture({
      window: { timezone: "+08:00", start_at: "not-a-date", end_at: "2026-08-15T10:00:00+08:00" },
    }),
    "start_at 非法",
  );
  assertUnavailable(usageFixture({ window: null }), "window 缺失");
});

test("Credits 必须是可解析的非负小数字符串", () => {
  const withCredits = (granted: unknown, available: unknown) =>
    usageFixture({
      summary: {
        request_count: 1,
        granted_credits: granted,
        available_credits: available,
        quota_status: "available",
      },
    });

  // 服务端契约固定为 decimal 字符串；收到数字说明契约已变，不静默接受。
  assertUnavailable(withCredits(4000, "600.00"), "granted 为数字");
  assertUnavailable(withCredits("4000.00", "not-a-number"), "available 非数字");
  assertUnavailable(withCredits("-1.00", "600.00"), "granted 为负");
  assertUnavailable(withCredits("4000.00", null), "available 为 null");
});

test("调用次数必须是非负整数", () => {
  const withCount = (count: unknown) =>
    usageFixture({
      summary: {
        request_count: count,
        granted_credits: "4000.00",
        available_credits: "600.00",
        quota_status: "available",
      },
    });

  assertUnavailable(withCount(-1), "次数为负");
  assertUnavailable(withCount(1.5), "次数非整数");
  assertUnavailable(withCount("245"), "次数为字符串");
  expect(parseAiQuotaUsage(withCount(0)).requestCount).toBe(0);
});

test("响应整体形状不符时判为不可用", () => {
  assertUnavailable(null, "空响应");
  assertUnavailable([usageFixture()], "数组响应");
  assertUnavailable({ account_kind: "individual" }, "缺少 window 与 summary");
});

test("额度记录按查询条件向宿主要，失败与额度同样归类", async () => {
  const query = { page: 1, pageSize: 20, start: "2026-11-25T16:00:00.000Z", end: "2026-12-25T06:00:00.000Z" };
  rustRequest.mockResolvedValueOnce({ list: [], total: 0 });
  await expect(fetchCreditRecords(query)).resolves.toEqual({ records: [], total: 0 });
  expect(rustRequest.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiAccount.creditRecords", query]);

  rustRequest.mockRejectedValueOnce(new RustHostError("ftai-account/signed-out", "", {}));
  await expect(fetchCreditRecords(query)).rejects.toMatchObject({ code: "unauthorized" });
});

test("消耗合计按同样的方式向宿主要", async () => {
  const query = { source: "desktop" as const, start: "2026-11-25T16:00:00.000Z", end: "2026-12-25T06:00:00.000Z" };
  rustRequest.mockResolvedValueOnce({ summary: { credits: "3", requests: 1 } });
  await expect(fetchCreditOverview(query)).resolves.toMatchObject({ requests: 1 });
  expect(rustRequest.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiAccount.creditOverview", query]);
});

test("宿主的失败归成两类：未登录或令牌被拒为 unauthorized，其余为 unavailable", async () => {
  rustRequest.mockResolvedValueOnce(usageFixture());
  await expect(fetchAiQuotaUsage()).resolves.toMatchObject({ accountKind: "team_seat" });
  expect(rustRequest.mock.calls.at(-1)?.[0]).toBe("ftaiAccount.quota");

  rustRequest.mockRejectedValueOnce(new RustHostError("ftai-account/signed-out", "", {}));
  await expect(fetchAiQuotaUsage()).rejects.toMatchObject({ code: "unauthorized" });
  for (const code of ["ftai-account/unreachable", "ftai-account/rejected", "disconnected"]) {
    rustRequest.mockRejectedValueOnce(new RustHostError(code, "", { message: "" }));
    await expect(fetchAiQuotaUsage()).rejects.toMatchObject({ code: "unavailable" });
  }
});
