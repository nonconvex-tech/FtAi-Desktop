import { test, expect } from "vitest";
import {
  buildReviewCommentTurnPayload,
  createReviewComment,
  reviewCommentsFromTurnPayload,
  normalizeReviewDiffSelection,
  reviewCommentSidesForDiffKind,
  reviewCommentsConflict,
  reviewCommentsForFileView,
  reviewCommentsForReviewView,
  snapshotReviewDiffSelection,
  stableTextIdentity,
  type ReviewComment,
  type ReviewCommentDraft,
} from "@/lib/review-comment.ts"
import { reviewCommentEditorKeyAction } from "@/components/app/changes/review-comment-editor.ts"

function draft(overrides: Partial<ReviewCommentDraft> = {}): ReviewCommentDraft {
  return {
    origin: "review",
    path: "/repo/src/app.ts",
    side: "right",
    startLine: 20,
    endLine: 20,
    comment: "请补充边界测试",
    snapshot: "const value = read();",
    sourceIdentity: "source-new",
    scopeId: "git:/repo:unstaged:",
    contextIdentity: "context-20",
    ...overrides,
  }
}

function comment(overrides: Partial<ReviewCommentDraft> = {}): ReviewComment {
  const result = createReviewComment(draft(overrides))
  expect(result).toBeTruthy()
  return result
}

test("Review 单列 gutter 为删除行使用左侧，其余源码行使用右侧", () => {
  expect(reviewCommentSidesForDiffKind("remove")).toStrictEqual(["left"])
  expect(reviewCommentSidesForDiffKind("add")).toStrictEqual(["right"])
  expect(reviewCommentSidesForDiffKind("context")).toStrictEqual(["right"])
  expect(reviewCommentSidesForDiffKind("fold")).toStrictEqual([])
  expect(reviewCommentSidesForDiffKind("meta")).toStrictEqual([])
})

test("Review 拖动以终点侧归一化跨侧与空位范围", () => {
  const rows = [
    { kind: "remove" as const, text: "old 1", oldLine: 1 },
    { kind: "add" as const, text: "new 1", newLine: 1 },
    { kind: "context" as const, text: "same 2", oldLine: 2, newLine: 2 },
    { kind: "remove" as const, text: "old 3", oldLine: 3 },
    { kind: "add" as const, text: "new 3", newLine: 3 },
    { kind: "context" as const, text: "same 4", oldLine: 4, newLine: 4 },
    { kind: "remove" as const, text: "old 5", oldLine: 5 },
    { kind: "add" as const, text: "new 5", newLine: 5 },
  ]

  expect(normalizeReviewDiffSelection(rows, 0, 1)).toStrictEqual({
    side: "right", startLine: 1, endLine: 1, visualStartIndex: 0, visualEndIndex: 1,
  })
  expect(normalizeReviewDiffSelection(rows, 0, 2)).toStrictEqual({
    side: "right", startLine: 1, endLine: 2, visualStartIndex: 0, visualEndIndex: 2,
  })
  expect(normalizeReviewDiffSelection(rows, 0, 3)).toStrictEqual({
    side: "left", startLine: 1, endLine: 3, visualStartIndex: 0, visualEndIndex: 3,
  })
  expect(normalizeReviewDiffSelection(rows, 1, 3)).toStrictEqual({
    side: "left", startLine: 1, endLine: 3, visualStartIndex: 1, visualEndIndex: 3,
  })
  expect(normalizeReviewDiffSelection(rows, 4, 6)).toStrictEqual({
    side: "left", startLine: 3, endLine: 5, visualStartIndex: 4, visualEndIndex: 6,
  })
})

test("Review 多行 snapshot 只截取归一化后的目标侧源码", () => {
  const rows = [
    { kind: "remove" as const, text: "old 1", oldLine: 1 },
    { kind: "add" as const, text: "new 1", newLine: 1 },
    { kind: "context" as const, text: "same 2", oldLine: 2, newLine: 2 },
  ]
  expect(snapshotReviewDiffSelection(rows, "right", 1, 2, "new 1\nsame 2\n")).toBe("new 1\nsame 2")
  expect(snapshotReviewDiffSelection(rows, "left", 1, 2, "old 1\nsame 2\n")).toBe("old 1\nsame 2")
  expect(snapshotReviewDiffSelection(rows, "right", 1, 2)).toBe("new 1\nsame 2")
  expect(snapshotReviewDiffSelection(rows, "right", 1, 3)).toBe(undefined)
})

test("Review 反向拖动仍由实际终点决定侧别并保留可视范围", () => {
  const rows = [
    { kind: "remove" as const, text: "old 10", oldLine: 10 },
    { kind: "add" as const, text: "new 20", newLine: 20 },
    { kind: "context" as const, text: "same", oldLine: 11, newLine: 21 },
    { kind: "remove" as const, text: "old 12", oldLine: 12 },
  ]
  expect(normalizeReviewDiffSelection(rows, 3, 1)).toStrictEqual({
    side: "right", startLine: 20, endLine: 22, visualStartIndex: 1, visualEndIndex: 3,
  })
  expect(normalizeReviewDiffSelection(rows, 0, -1)).toBe(null)
  expect(normalizeReviewDiffSelection(rows, 0, 99)).toBe(null)
  expect(normalizeReviewDiffSelection([
    rows[0]!,
    { kind: "fold", text: "" },
    rows[1]!,
  ], 0, 2)).toBe(null)
})

test("Review 纯增删块的空侧坐标从相邻 context 连续映射", () => {
  const added = [
    { kind: "context" as const, text: "before", oldLine: 7, newLine: 7 },
    { kind: "add" as const, text: "new 8", newLine: 8 },
    { kind: "add" as const, text: "new 9", newLine: 9 },
    { kind: "context" as const, text: "after", oldLine: 8, newLine: 10 },
  ]
  expect(normalizeReviewDiffSelection(added, 2, 3)).toStrictEqual({
    side: "right", startLine: 9, endLine: 10, visualStartIndex: 2, visualEndIndex: 3,
  })

  const removed = [
    { kind: "context" as const, text: "before", oldLine: 7, newLine: 7 },
    { kind: "remove" as const, text: "old 8", oldLine: 8 },
    { kind: "remove" as const, text: "old 9", oldLine: 9 },
    { kind: "context" as const, text: "after", oldLine: 10, newLine: 8 },
  ]
  expect(normalizeReviewDiffSelection(removed, 2, 3)).toStrictEqual({
    side: "right", startLine: 8, endLine: 9, visualStartIndex: 2, visualEndIndex: 3,
  })
})

test("Review 单行按 scope 去重，文件同范围全局去重但重叠范围可以共存", () => {
  const existing = comment()
  expect(reviewCommentsConflict(existing, draft())).toBe(true)
  expect(reviewCommentsConflict(existing, draft({ scopeId: "git:/repo:staged:" }))).toBe(false)
  expect(reviewCommentsConflict(existing, draft({
    origin: "file",
    scopeId: "file:/repo/src/app.ts",
  }))).toBe(true)
  expect(reviewCommentsConflict(existing, draft({
    origin: "file",
    startLine: 20,
    endLine: 22,
    scopeId: "file:/repo/src/app.ts",
  }))).toBe(false)
})

test("文件多行范围允许重叠且投影保持创建顺序", () => {
  const source = stableTextIdentity("a\nb\nc\nd")
  const first = comment({
    origin: "file",
    startLine: 2,
    endLine: 4,
    sourceIdentity: source,
    scopeId: "file:/repo/src/app.ts",
  })
  const second = comment({
    origin: "file",
    startLine: 2,
    endLine: 3,
    sourceIdentity: source,
    scopeId: "file:/repo/src/app.ts",
  })
  const projected = reviewCommentsForFileView([first, second], {
    path: "/repo/src/app.ts",
    sourceIdentity: source,
  })
  expect(projected.map((item) => item.id)).toStrictEqual([first.id, second.id])
  expect(reviewCommentsConflict(first, second)).toBe(false)
})

test("Review/File 双向共享右侧评论，左侧与源码身份不符时不误投影", () => {
  const fileRight = comment({ origin: "file", scopeId: "file:/repo/src/app.ts" })
  const reviewRight = comment()
  const reviewLeft = comment({
    side: "left",
    sourceIdentity: "source-old",
    scopeId: "git:/repo:unstaged:",
  })
  const stale = comment({ sourceIdentity: "stale-source" })

  expect(reviewCommentsForReviewView([fileRight, reviewRight, reviewLeft, stale], {
      path: "/repo/src/app.ts",
      scopeId: "git:/repo:unstaged:",
      leftSourceIdentity: "source-old",
      rightSourceIdentity: "source-new",
    }).map((item) => item.id)).toStrictEqual([fileRight.id, reviewRight.id, reviewLeft.id])
  expect(reviewCommentsForFileView([fileRight, reviewRight, reviewLeft, stale], {
      path: "/repo/src/app.ts",
      sourceIdentity: "source-new",
    }).map((item) => item.id)).toStrictEqual([fileRight.id, reviewRight.id])
})

test("仅评论空正文仍生成可信输入，comment 与 snapshot 分成两条 Text 并按 id 关联", () => {
  const reviewComment = comment({ comment: "请改成空值安全写法", snapshot: "dangerous();" })
  const payload = buildReviewCommentTurnPayload([reviewComment], "zh-CN")
  expect(payload.trustedText).toBeTruthy()
  expect(payload.snapshotText).toBeTruthy()

  const trusted = JSON.parse(payload.trustedText)
  const context = JSON.parse(payload.snapshotText)
  expect(trusted.comments[0].commentId).toBe(reviewComment.id)
  expect(trusted.comments[0].comment).toBe("请改成空值安全写法")
  expect(Object.hasOwn(trusted.comments[0], "snapshot")).toBe(false)
  expect(context.comments[0].commentId).toBe(reviewComment.id)
  expect(context.comments[0].snapshot).toBe("dangerous();")
  expect(Object.hasOwn(context.comments[0], "comment")).toBe(false)
  expect(payload.trustedText.includes("引用 1")).toBe(false)
})

test("行评论双语提示词写明 side=left 为改动前行号并统一引用格式引号", () => {
  const reviewComment = comment({ side: "left", comment: "恢复旧写法", snapshot: "oldCall();" })
  const zhTrusted = JSON.parse(buildReviewCommentTurnPayload([reviewComment], "zh-CN").trustedText!)
  const enTrusted = JSON.parse(buildReviewCommentTurnPayload([reviewComment], "en-US").trustedText!)

  expect(zhTrusted.instruction).toMatch(/side 为 "left" 时指改动前（原始）版本/)
  expect(zhTrusted.instruction).toMatch(/不要使用“引用 N：…”格式/)
  expect(zhTrusted.instruction).not.toMatch(/‘引用 N：’/)
  expect(enTrusted.instruction).toMatch(/side is "left"/)
  expect(enTrusted.instruction).toMatch(/pre-change \(original\) version/)
  expect(enTrusted.instruction).toMatch(/Do not use the ‘Reference N: …’ response format/)
})

test("已发送的评论与快照文本还原成行评论，来源按 scopeId 判断", () => {
  const fromReview = comment({ comment: "请改成空值安全写法", snapshot: "dangerous();" })
  const fromFile = comment({ origin: "file", scopeId: "file:/repo/src/app.ts", comment: "这里加注释" })
  const payload = buildReviewCommentTurnPayload([fromReview, fromFile], "zh-CN")
  expect(reviewCommentsFromTurnPayload(payload.trustedText!, payload.snapshotText!, 42)).toStrictEqual([
    { ...fromReview, createdAt: 42 },
    { ...fromFile, createdAt: 42 },
  ])
  expect(reviewCommentsFromTurnPayload("普通正文", payload.snapshotText!, 42)).toBe(null)
})


test("评论编辑框：裸 Enter 提交，Command/Ctrl+Enter 换行，组合输入与 Shift/Alt 不处理", () => {
  const key = (overrides: Partial<Parameters<typeof reviewCommentEditorKeyAction>[0]> = {}) => ({
    key: "Enter",
    isComposing: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  })
  expect(reviewCommentEditorKeyAction(key())).toBe("submit")
  expect(reviewCommentEditorKeyAction(key({ metaKey: true }))).toBe("newline")
  expect(reviewCommentEditorKeyAction(key({ ctrlKey: true }))).toBe("newline")
  expect(reviewCommentEditorKeyAction(key({ shiftKey: true }))).toBe(null)
  expect(reviewCommentEditorKeyAction(key({ altKey: true }))).toBe(null)
  expect(reviewCommentEditorKeyAction(key({ isComposing: true }))).toBe(null)
  expect(reviewCommentEditorKeyAction(key({ key: "a", metaKey: true }))).toBe(null)
})
