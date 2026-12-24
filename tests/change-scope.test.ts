import { expect, it } from "vitest";
import { normalizeReviewSelection, reviewRange } from "@/lib/change-scope";
import { findTurnChanges } from "@/lib/turn-changes";
import type { Message } from "@/types";

const repo = { branches: ["dev", "main"], defaultBranch: "main" };

it.each([
  ["默认分支由宿主取", { scope: "branch" }, true, repo, { scope: "branch", reference: undefined }],
  ["选过的分支", { scope: "branch", branch: "dev" }, true, repo, { scope: "branch", reference: "dev" }],
  ["一个分支都没有时改看未提交的", { scope: "branch" }, true, { branches: [], defaultBranch: null }, { scope: "uncommitted" }],
  ["有分支但没有默认分支时不改", { scope: "branch" }, true, { branches: ["dev"], defaultBranch: null }, { scope: "branch", reference: undefined }],
  ["还不知道有哪些分支时不改", { scope: "branch" }, true, null, { scope: "branch", reference: undefined }],
  ["提交不受之前选的分支影响", { scope: "commit", commit: "abc", branch: "dev" }, true, repo, { scope: "commit", reference: "abc" }],
  ["未提交的没有基准", { scope: "uncommitted", commit: "abc", branch: "dev" }, true, repo, { scope: "uncommitted" }],
  ["不在项目里只看轮次", { scope: "branch", branch: "dev" }, false, repo, { scope: "lastTurn" }],
] as const)("对比范围：%s", (_name, selection, project, bases, expected) => {
  expect(reviewRange(selection, project, bases as never)).toEqual(expected);
});

it.each([
  ["没有保存过", undefined, null],
  ["旧版的已暂存范围", { scope: "staged" }, { scope: "branch" }],
  ["分支与提交都记着", { scope: "commit", commit: "abc", branch: "dev" }, { scope: "commit", commit: "abc", branch: "dev" }],
  ["不认识的字段与类型丢掉", { scope: "lastTurn", commit: 1, branch: "", turnId: "t1" }, { scope: "lastTurn" }],
])("读回保存的范围：%s", (_name, saved, expected) => {
  expect(normalizeReviewSelection(saved)).toEqual(expected);
});

it("轮次改动：默认取最近有改动的一轮，指定时取那一轮", () => {
  const turn = (turnId: string, files: number) =>
    ({ role: "assistant", turnChanges: { turnId, files: Array(files).fill({}) } }) as unknown as Message;
  const messages = [turn("t1", 1), turn("t2", 2), { role: "user" } as Message, turn("t3", 0)];
  expect(findTurnChanges(messages)?.turnId).toBe("t2");
  expect(findTurnChanges(messages, "t1")?.turnId).toBe("t1");
  expect(findTurnChanges(messages, "t9")).toBeUndefined();
  expect(findTurnChanges(undefined)).toBeUndefined();
});
