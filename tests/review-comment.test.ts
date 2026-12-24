import { test, expect } from "vitest";
import {
  buildReviewCommentTurnPayload,
  createReviewComment,
  diffSelectionLines,
  reviewCommentsFromTurnPayload,
  normalizeReviewDiffSelection,
  relocateLines,
  reviewCommentSideForDiffKind,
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
  expect(reviewCommentSideForDiffKind("remove")).toBe("left")
  expect(reviewCommentSideForDiffKind("add")).toBe("right")
  expect(reviewCommentSideForDiffKind("context")).toBe("right")
  expect(reviewCommentSideForDiffKind("fold")).toBeUndefined()
  expect(reviewCommentSideForDiffKind("meta")).toBeUndefined()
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

test("diff 选区的行号范围：优先新文件行号，跳过折叠段与说明行，只有一端在行上时按那一行", () => {
  const rows = [
    { kind: "meta" as const, text: "@@" },
    { kind: "context" as const, text: "same", oldLine: 7, newLine: 9 },
    { kind: "remove" as const, text: "old", oldLine: 8 },
    { kind: "add" as const, text: "new", newLine: 10 },
    { kind: "fold" as const, text: "" },
  ]
  expect(diffSelectionLines(rows, 1, 3)).toStrictEqual({ startLine: 8, endLine: 10 })
  expect(diffSelectionLines(rows, 3, 0)).toStrictEqual({ startLine: 8, endLine: 10 })
  expect(diffSelectionLines(rows, 1, null)).toStrictEqual({ startLine: 9, endLine: 9 })
  expect(diffSelectionLines(rows, 4, 4)).toBeNull()
  expect(diffSelectionLines(rows, null, null)).toBeNull()
})

test("文件变了以后找回评论的那几行；自己被改或被删时标出来，位置取改动处", () => {
  const lines = (...items: (string | number)[]) => items.join("\n") + "\n"
  const before = lines(1, 2, 3, 4, 5, 6)
  const moved = (after: string, start: number, end = start) => {
    const { startLine, endLine, changed } = relocateLines(before, after, start, end)
    return [startLine, endLine, changed]
  }
  // 上方增删、末尾追加，跟着走
  expect(moved(lines("新", "新", 1, 2, 3, 4, 5, 6), 3, 4)).toEqual([5, 6, false])
  expect(moved(lines(2, 3, 4, 5, 6), 3)).toEqual([2, 2, false])
  expect(moved(lines(1, 2, 3, 4, 5, 6, "新"), 6)).toEqual([6, 6, false])
  // 自己被改：停在改后的行；中间插了一行也算改动
  expect(moved(lines(1, 2, "改", 4, 5, 6), 3)).toEqual([3, 3, true])
  expect(moved(lines(1, 2, 3, "插", 4, 5, 6), 3, 4)).toEqual([3, 5, true])
  expect(moved(lines("新", 1, 2, "甲", "乙", 5, 6), 3, 4)).toEqual([4, 5, true])
  // 被删：停在原处之后的那一行；末尾的不越界
  expect(moved(lines(1, 2, 5, 6), 3, 4)).toEqual([3, 3, true])
  expect(moved("1\n2", 5, 6)).toEqual([2, 2, true])
  // 只换了换行符不算改动
  expect(moved(["新", 1, 2, 3, 4, 5, 6, ""].join("\r\n"), 3)).toEqual([4, 4, false])
})
