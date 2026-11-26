import { test, expect } from "vitest";
import {
  PERSONAL_SUBJECT_ID,
  buildLoginSubjects,
  canSwitchLoginSubject,
  defaultLoginSubject,
  subjectCompanyId,
} from "@/lib/login-subject.ts";
import type { User } from "@/types/index.ts";

function user(overrides: Partial<User> = {}): User {
  return { id: "1", name: "张三", email: "z@example.com", ...overrides };
}

test("个人主体恒在首位，公司按接口顺序排在其后", () => {
  const subjects = buildLoginSubjects(user({
    activeCompanyId: "7",
    availableCompanies: [{ id: "7", name: "甲团队" }, { id: "9", name: "乙团队" }],
  }));

  expect(subjects.map((subject) => subject.id)).toStrictEqual([PERSONAL_SUBJECT_ID, "7", "9"]);
  expect(subjects[0].kind).toBe("personal");
  expect(subjects[1].kind).toBe("company");
});

test("个人主体展示用户名，公司主体展示公司名", () => {
  const subjects = buildLoginSubjects(user({
    name: "张三",
    availableCompanies: [{ id: "7", name: "甲团队" }],
  }));

  expect(subjects[0].name).toBe("张三");
  expect(subjects[1].name).toBe("甲团队");
});

// activeCompanyId 为 null 表示上次用的是个人模式，不能与「公司 id 为 '0'」混淆。
test("activeCompanyId 为 null 时标记个人主体为上次使用", () => {
  const subjects = buildLoginSubjects(user({
    activeCompanyId: null,
    availableCompanies: [{ id: "0", name: "内部" }],
  }));

  expect(subjects[0].active).toBe(true);
  expect(subjects[1].active).toBe(false);
});

test("activeCompanyId 命中公司时只标记该公司为上次使用", () => {
  const subjects = buildLoginSubjects(user({
    activeCompanyId: "9",
    availableCompanies: [{ id: "7", name: "甲" }, { id: "9", name: "乙" }],
  }));

  expect(subjects.map((subject) => subject.active)).toStrictEqual([false, false, true]);
});

test("未登录时没有可选主体", () => {
  expect(buildLoginSubjects(null)).toStrictEqual([]);
});

test("默认选中上次使用的主体", () => {
  const subjects = buildLoginSubjects(user({
    activeCompanyId: "9",
    availableCompanies: [{ id: "7", name: "甲" }, { id: "9", name: "乙" }],
  }));

  expect(defaultLoginSubject(subjects)?.id).toBe("9");
});

// 上次使用的公司被移除成员关系后不会出现在列表里，此时必须仍有默认选中项，
// 否则「确认登录」按钮会一直是禁用态。
test("上次使用的公司已不可用时回落到个人主体", () => {
  const subjects = buildLoginSubjects(user({
    activeCompanyId: "42",
    availableCompanies: [{ id: "7", name: "甲" }],
  }));

  expect(subjects.some((subject) => subject.active)).toBe(false);
  expect(defaultLoginSubject(subjects)?.id).toBe(PERSONAL_SUBJECT_ID);
});

test("空列表没有默认选中项", () => {
  expect(defaultLoginSubject([])).toBe(null);
});

// 账号菜单的「切换组织」入口只在真有别处可去时才出现，否则是无效入口。
test("有公司可切换时才允许切换主体", () => {
  expect(canSwitchLoginSubject(user({ availableCompanies: [{ id: "7", name: "甲" }] }))).toBe(true);
});

test("只有个人主体时不允许切换", () => {
  expect(canSwitchLoginSubject(user({ availableCompanies: [] }))).toBe(false);
  expect(canSwitchLoginSubject(user())).toBe(false);
  expect(canSwitchLoginSubject(null)).toBe(false);
});

// 切换接口用 null 表达个人模式，不能把 'personal' 这个前端标识透传给后端。
test("个人主体转换为 null，公司主体转换为公司 id", () => {
  const subjects = buildLoginSubjects(user({
    availableCompanies: [{ id: "7", name: "甲" }],
  }));

  expect(subjectCompanyId(subjects[0])).toBe(null);
  expect(subjectCompanyId(subjects[1])).toBe("7");
});
