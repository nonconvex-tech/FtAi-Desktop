import { test, expect, vi } from "vitest";
import { fetchLoginSubjectSubscriptions, parseLoginSubjectSubscriptions } from "@/services/account-subscription.service.ts";

/** 套餐与额度由 Rust 宿主的 ftai-account 取，这里桩掉宿主协议的请求。 */
const rustRequest = vi.hoisted(() => vi.fn());
vi.mock("@/services/rust/rust-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/rust/rust-client")>(),
  rustRequest,
}));
const { RustHostError } = await import("@/services/rust/rust-client");
import {
  resolveSubjectPlanLabel,
  resolveSubjectPlanVariant,
  subjectSubscription,
} from "@/lib/login-subject.ts";

function t(key: string): string {
  return key.startsWith("selectSubject.plans.") ? `[${key}]` : key;
}

function joinedCompaniesFixture(overrides: Record<string, unknown> = {}) {
  return {
    personal_subscription: {
      status: "active",
      plan_key: "personal_pro",
      plan_name: "专业版 Pro",
      plan_tier: "personal",
    },
    personal_account: { visible: true, can_switch: true },
    companies: [
      {
        id: "7",
        name: "甲团队",
        subscription: {
          status: "active",
          plan_key: "business_team",
          plan_name: "商业版 Team",
          plan_tier: "business",
        },
      },
      {
        id: "9",
        name: "乙团队",
        subscription: { status: "none", plan_key: null, plan_name: null, plan_tier: null },
      },
    ],
    ...overrides,
  };
}

test("解析个人与各公司的套餐信息", () => {
  const result = parseLoginSubjectSubscriptions(joinedCompaniesFixture());

  expect(result.personal?.planKey).toBe("personal_pro");
  expect(result.companies["7"]?.planKey).toBe("business_team");
  // 无订阅记录的公司保留空订阅对象，让徽标走「免费档」兜底，而不是整行不显示。
  expect(result.companies["9"]).toEqual({ planKey: null, planName: null });
});

test("响应形状不符时回退为空集合而不是抛错", () => {
  expect(parseLoginSubjectSubscriptions(null)).toEqual({ companies: {} });
  expect(parseLoginSubjectSubscriptions([])).toEqual({ companies: {} });
  expect(parseLoginSubjectSubscriptions({ companies: "nope" })).toEqual({ companies: {} });
  expect(parseLoginSubjectSubscriptions({ companies: [{ id: "7" }] })).toEqual({ companies: {} });
});

test("标准套餐按 plan_key 本地化，不采用后端单一语言 plan_name", () => {
  // 后端 plan_name 可能只有一种语言（例如英文 Enterprise），标准套餐必须跟随界面语言。
  expect(
    resolveSubjectPlanLabel({ planKey: "personal_free", planName: "免费版 Free" }, t),
  ).toBe("[selectSubject.plans.personalFree]");
  expect(
    resolveSubjectPlanLabel({ planKey: "business_enterprise", planName: "Enterprise" }, t),
  ).toBe("[selectSubject.plans.businessEnterprise]");
});

test("非标准套餐展示 plan_name；缺失时按 plan_key 本地化，未知 key 回退原值", () => {
  expect(resolveSubjectPlanLabel(undefined, t)).toBeUndefined();
  expect(resolveSubjectPlanLabel({ planKey: "personal_pro", planName: null }, t)).toBe(
    "[selectSubject.plans.personalPro]",
  );
  // 未知 key 没有本地化键，才落到后端 plan_name。
  expect(resolveSubjectPlanLabel({ planKey: "custom", planName: "定制套餐" }, t)).toBe("定制套餐");
  expect(resolveSubjectPlanLabel({ planKey: "custom", planName: null }, t)).toBe("custom");
  expect(resolveSubjectPlanLabel({ planKey: null, planName: null }, t)).toBe(
    "[selectSubject.plans.free]",
  );
});

test("套餐徽标档位按 plan_key 划分五档，团队免费档与未知 key 回退 free", () => {
  expect(resolveSubjectPlanVariant({ planKey: "personal_free" })).toBe("free");
  expect(resolveSubjectPlanVariant({ planKey: "personal_plus" })).toBe("plus");
  expect(resolveSubjectPlanVariant({ planKey: "personal_pro" })).toBe("pro");
  expect(resolveSubjectPlanVariant({ planKey: "business_free" })).toBe("free");
  expect(resolveSubjectPlanVariant({ planKey: "business_team" })).toBe("team");
  expect(resolveSubjectPlanVariant({ planKey: "business_enterprise" })).toBe("enterprise");
  expect(resolveSubjectPlanVariant({ planKey: null, planName: null })).toBe("free");
  expect(resolveSubjectPlanVariant({ planKey: "custom", planName: "定制套餐" })).toBe("free");
  expect(resolveSubjectPlanVariant(undefined)).toBe("free");

  const plans = parseLoginSubjectSubscriptions(joinedCompaniesFixture());
  expect(subjectSubscription({ id: "personal", kind: "personal" }, plans)?.planKey).toBe("personal_pro");
  expect(subjectSubscription({ id: "7", kind: "company" }, plans)?.planKey).toBe("business_team");
  expect(subjectSubscription({ id: "9", kind: "company" }, plans)).toEqual({ planKey: null, planName: null });
  expect(subjectSubscription(undefined, plans)).toBeUndefined();
});

test("经宿主取套餐：未登录时为空集合，其余失败抛给调用方降级", async () => {
  rustRequest.mockResolvedValueOnce(joinedCompaniesFixture());
  await expect(fetchLoginSubjectSubscriptions()).resolves.toMatchObject({ personal: { planKey: "personal_pro" } });
  expect(rustRequest.mock.calls.at(-1)?.[0]).toBe("ftaiAccount.subjectPlans");

  rustRequest.mockRejectedValueOnce(new RustHostError("ftai-account/signed-out", "", {}));
  await expect(fetchLoginSubjectSubscriptions()).resolves.toEqual({ companies: {} });

  rustRequest.mockRejectedValueOnce(new RustHostError("ftai-account/unreachable", "", {}));
  await expect(fetchLoginSubjectSubscriptions()).rejects.toMatchObject({ code: "unreachable" });
});
