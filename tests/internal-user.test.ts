import { test, expect } from "vitest";
import { INTERNAL_COMPANY_ID, isInternalUser } from "@/lib/internal-user.ts";
import type { User } from "@/types/index.ts";

function user(overrides: Partial<User> = {}): User {
  return { id: "1", name: "u", email: "u@example.com", ...overrides };
}

function companies(...ids: string[]) {
  return ids.map((id) => ({ id, name: `company-${id}` }));
}

test("当前激活公司为内部公司时判定为内部用户", () => {
  expect(isInternalUser(user({ activeCompanyId: INTERNAL_COMPANY_ID }))).toBe(true);
});

// 登录时已显式选择主体，激活公司就是用户的真实意图；选了外部主体就不该
// 再看到内部功能，因此可切换列表里有内部公司也不放行。
test("激活公司为外部公司时，可切换列表包含内部公司也不放行", () => {
  expect(isInternalUser(user({
      activeCompanyId: "42",
      availableCompanies: companies("42", INTERNAL_COMPANY_ID),
    }))).toBe(false);
});

test("激活公司不是内部公司时不是内部用户", () => {
  expect(isInternalUser(user({ activeCompanyId: "42", availableCompanies: companies("42", "7") }))).toBe(false);
});

// 个人模式下后端返回 null，它与「id 为 0 的公司」是两回事，不能混为一谈。
test("个人模式（activeCompanyId 为 null）不是内部用户", () => {
  expect(isInternalUser(user({ activeCompanyId: null, availableCompanies: [] }))).toBe(false);
});

// 护栏的默认状态是关闭：未登录或旧接口没有该字段时一律不放行。
test("未登录与公司字段缺失一律不是内部用户", () => {
  expect(isInternalUser(null)).toBe(false);
  expect(isInternalUser(user())).toBe(false);
});

// 公司 id 由后端 i64 序列化为字符串下发，数字 0 不是合法形态。
test("内部公司 id 是字符串而非数字", () => {
  expect(INTERNAL_COMPANY_ID).toBe("0");
  expect(isInternalUser(user({ activeCompanyId: "0" }))).toBe(true);
  // @ts-expect-error 数字 0 不是接口下发的形态，不能被误判为内部公司。
  expect(isInternalUser(user({ activeCompanyId: 0 }))).toBe(false);
});
