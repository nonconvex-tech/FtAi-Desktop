import { diffArrays } from "diff"
import type { AppLocale } from "../i18n"
import { getReviewCommentInstruction } from "../prompts/review-comment.ts"
import { parseTypedTurnText, REVIEW_COMMENT_TEXT_TYPE, REVIEW_SNAPSHOT_TEXT_TYPE, stringifyTurnText } from "./chat-turn-text.ts"

export type ReviewCommentSide = "left" | "right"
export type ReviewCommentOrigin = "review" | "file"

export interface ReviewDiffSelectionRow {
  kind: "context" | "add" | "remove" | "fold" | "meta"
  text: string
  oldLine?: number
  newLine?: number
}

export interface NormalizedReviewDiffSelection {
  side: ReviewCommentSide
  startLine: number
  endLine: number
  visualStartIndex: number
  visualEndIndex: number
}

/** 会话级本地行评论；comment 是可信指令，snapshot 只是冻结的不可信源码上下文。 */
export interface ReviewComment {
  id: string
  origin: ReviewCommentOrigin
  path: string
  side: ReviewCommentSide
  startLine: number
  endLine: number
  comment: string
  snapshot: string
  /** 创建时完整 old/new 文件内容的稳定身份；刷新后不匹配就不投影到当前行。 */
  sourceIdentity: string
  /** 审阅维度身份；文件来源使用 file:<path>，Review 来源包含 scope/reference/turn。 */
  scopeId: string
  /** hunk/选区的冻结身份，供 transport 关联与诊断，不用于文本搜索定位。 */
  contextIdentity: string
  createdAt: number
}

export type ReviewCommentDraft = Omit<ReviewComment, "id" | "createdAt">
/** 评论针对的那一段源码，还没写评论内容。 */
export type ReviewCommentTarget = Omit<ReviewCommentDraft, "comment">

let reviewCommentSeq = 0

function nextReviewCommentId(): string {
  reviewCommentSeq += 1
  return `review-comment-${Date.now().toString(36)}-${reviewCommentSeq.toString(36)}`
}

function normalizePath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/")
  return normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized
}

/** 轻量稳定摘要只用于检测“还是同一份源码”，不会充当安全哈希。 */
export function stableTextIdentity(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

export function createReviewComment(input: ReviewCommentDraft): ReviewComment | null {
  if (!input.comment.trim() || input.startLine < 1 || input.endLine < input.startLine) return null
  return {
    ...input,
    path: normalizePath(input.path),
    id: nextReviewCommentId(),
    createdAt: Date.now(),
  }
}

export function cloneReviewComments(comments: readonly ReviewComment[]): ReviewComment[] {
  return comments.map((comment) => ({ ...comment }))
}

export function reviewCommentMatchesSource(
  comment: ReviewComment,
  path: string,
  side: ReviewCommentSide,
  sourceIdentity: string,
): boolean {
  return normalizePath(comment.path) === normalizePath(path)
    && comment.side === side
    && comment.sourceIdentity === sourceIdentity
}

export function reviewCommentSideForDiffKind(
  kind: ReviewDiffSelectionRow["kind"],
): ReviewCommentSide | undefined {
  if (kind === "remove") return "left"
  if (kind === "add") return "right"
  // 单列 Review gutter 中，未修改行代表当前文件位置，因此统一锚定右侧源码。
  if (kind === "context") return "right"
  return undefined
}

/** 一行在某一侧的行号；这一侧没有这一行时为 undefined。 */
export function directLineForSide(
  row: ReviewDiffSelectionRow,
  side: ReviewCommentSide,
): number | undefined {
  return side === "left" ? row.oldLine : row.newLine
}

function changeBlockBounds(
  rows: readonly ReviewDiffSelectionRow[],
  rowIndex: number,
): { start: number; end: number } {
  let start = rowIndex
  let end = rowIndex
  while (start > 0 && (rows[start - 1]?.kind === "add" || rows[start - 1]?.kind === "remove")) start -= 1
  while (end + 1 < rows.length && (rows[end + 1]?.kind === "add" || rows[end + 1]?.kind === "remove")) end += 1
  return { start, end }
}

/**
 * 把变更块另一侧的空位映射到目标源码坐标。配对块优先沿用另一侧首行，纯增/纯删块则从相邻
 * context 的插入位置开始递增；这个映射只用于拖动起点，终点始终拥有目标侧的真实行号。
 */
function alignedLineForSide(
  rows: readonly ReviewDiffSelectionRow[],
  rowIndex: number,
  side: ReviewCommentSide,
): number | undefined {
  const row = rows[rowIndex]
  if (!row) return undefined
  const direct = directLineForSide(row, side)
  if (direct !== undefined) return direct
  if (row.kind !== "add" && row.kind !== "remove") return undefined

  const { start, end } = changeBlockBounds(rows, rowIndex)
  const actualLines = rows
    .slice(start, end + 1)
    .map((item) => directLineForSide(item, side))
    .filter((line): line is number => line !== undefined)
  let baseLine: number | undefined = actualLines[0]
  if (baseLine === undefined) {
    for (let index = end + 1; index < rows.length && baseLine === undefined; index += 1) {
      baseLine = directLineForSide(rows[index]!, side)
    }
  }
  if (baseLine === undefined) {
    for (let index = start - 1; index >= 0 && baseLine === undefined; index -= 1) {
      const previous = directLineForSide(rows[index]!, side)
      if (previous !== undefined) baseLine = previous + 1
    }
  }
  if (baseLine === undefined) return undefined

  const missingKind = side === "left" ? "add" : "remove"
  let offset = 0
  for (let index = start; index < rowIndex; index += 1) {
    if (rows[index]?.kind === missingKind) offset += 1
  }
  return baseLine + offset
}

/** 终点决定最终 L/R 侧，起点若在另一侧则先映射到该侧对应坐标，再得到单一连续源码范围。 */
export function normalizeReviewDiffSelection(
  rows: readonly ReviewDiffSelectionRow[],
  startRowIndex: number,
  endRowIndex: number,
): NormalizedReviewDiffSelection | null {
  const startRow = rows[startRowIndex]
  const endRow = rows[endRowIndex]
  if (!startRow || !endRow) return null
  const visualStartIndex = Math.min(startRowIndex, endRowIndex)
  const visualEndIndex = Math.max(startRowIndex, endRowIndex)
  // fold/meta 没有可见源码，跨过它会把用户没看到的内容静默塞进 snapshot，因此把它视为拖动边界。
  if (rows.slice(visualStartIndex, visualEndIndex + 1).some((row) => (
    reviewCommentSideForDiffKind(row.kind) === undefined
  ))) return null
  const side = reviewCommentSideForDiffKind(endRow.kind)
  if (!side) return null
  const start = alignedLineForSide(rows, startRowIndex, side)
  const end = directLineForSide(endRow, side)
  if (start === undefined || end === undefined) return null
  return {
    side,
    startLine: Math.min(start, end),
    endLine: Math.max(start, end),
    visualStartIndex,
    visualEndIndex,
  }
}

/** 选中的 diff 行对应的行号范围；只有一端落在行上时按那一行算，选中的行都没有行号时为 null。 */
export function diffSelectionLines(
  rows: readonly ReviewDiffSelectionRow[],
  startRowIndex: number | null,
  endRowIndex: number | null,
): { startLine: number; endLine: number } | null {
  const start = startRowIndex ?? endRowIndex
  const end = endRowIndex ?? startRowIndex
  if (start === null || end === null) return null
  let startLine = Infinity
  let endLine = 0
  for (const row of rows.slice(Math.min(start, end), Math.max(start, end) + 1)) {
    const line = row.newLine ?? row.oldLine
    if (!line) continue
    startLine = Math.min(startLine, line)
    endLine = Math.max(endLine, line)
  }
  return endLine ? { startLine, endLine } : null
}

/**
 * 文件从 `before` 变成 `after` 后，原来的几行现在在哪。这几行自己被改或被删时 `changed` 为 true，
 * 位置取改动处。行尾的回车不算改动（Windows 上编辑器可能整份换掉换行符）。
 */
export function relocateLines(
  before: string,
  after: string,
  startLine: number,
  endLine: number,
): { startLine: number; endLine: number; changed: boolean } {
  if (before === after) return { startLine, endLine, changed: false }
  const [from, to] = [before, after].map((text) => text.split(/\r?\n/)) as [string[], string[]]
  const parts = diffArrays(from, to)
  const relocate = (line: number) => {
    // 走过的行数；相邻的删除与新增合成一处改动
    let passed = 0
    let moved = 0
    for (let index = 0; index < parts.length; index += 1) {
      let removed = 0
      let added = 0
      for (; parts[index]?.removed || parts[index]?.added; index += 1) {
        if (parts[index]!.removed) removed += parts[index]!.count
        else added += parts[index]!.count
      }
      if (line <= passed + removed) return moved + Math.max(1, Math.min(line - passed, added))
      passed += removed
      moved += added
      const same = parts[index]?.count ?? 0
      if (line <= passed + same) return moved + line - passed
      passed += same
      moved += same
    }
    return moved
  }
  const start = Math.min(relocate(startLine), to.length)
  const end = Math.min(relocate(endLine), to.length)
  return {
    startLine: start,
    endLine: end,
    changed: from.slice(startLine - 1, endLine).join("\n") !== to.slice(start - 1, end).join("\n"),
  }
}

/** 优先从完整目标侧源码截取 snapshot；缺少完整源码时，仅在 diff 覆盖了全部目标行时回退。 */
export function snapshotReviewDiffSelection(
  rows: readonly ReviewDiffSelectionRow[],
  side: ReviewCommentSide,
  startLine: number,
  endLine: number,
  source?: string | null,
): string | undefined {
  if (startLine < 1 || endLine < startLine) return undefined
  if (source !== undefined && source !== null) {
    const sourceLines = source.split("\n")
    if (endLine > sourceLines.length) return undefined
    return sourceLines.slice(startLine - 1, endLine).join("\n")
  }

  const lines = new Map<number, string>()
  for (const row of rows) {
    const line = directLineForSide(row, side)
    if (line !== undefined) lines.set(line, row.text)
  }
  const snapshot: string[] = []
  for (let line = startLine; line <= endLine; line += 1) {
    const text = lines.get(line)
    if (text === undefined) return undefined
    snapshot.push(text)
  }
  return snapshot.join("\n")
}

export function reviewCommentsForReviewView(
  comments: readonly ReviewComment[],
  input: {
    path: string
    leftPath?: string
    scopeId: string
    leftSourceIdentity: string
    rightSourceIdentity: string
  },
): ReviewComment[] {
  return comments.filter((comment) => {
    const belongsToScope = comment.origin === "file"
      ? comment.side === "right"
      : comment.scopeId === input.scopeId
    const sourceIdentity = comment.side === "left"
      ? input.leftSourceIdentity
      : input.rightSourceIdentity
    return belongsToScope
      && reviewCommentMatchesSource(
        comment,
        comment.side === "left" ? input.leftPath ?? input.path : input.path,
        comment.side,
        sourceIdentity,
      )
  })
}

export function reviewCommentsForFileView(
  comments: readonly ReviewComment[],
  input: { path: string; sourceIdentity: string },
): ReviewComment[] {
  return comments.filter((comment) => (
    comment.side === "right"
    && reviewCommentMatchesSource(comment, input.path, "right", input.sourceIdentity)
  ))
}

/**
 * 完全相同的文件范围不重复；Review 自身还区分 scope。同一范围已从文件面板同步进 Review 时，
 * Review 的加号也必须消失，不能再造一条视觉上重叠的评论。
 */
export function reviewCommentsConflict(
  existing: ReviewCommentTarget,
  candidate: ReviewCommentTarget,
): boolean {
  if (
    normalizePath(existing.path) !== normalizePath(candidate.path)
    || existing.side !== candidate.side
    || existing.startLine !== candidate.startLine
    || existing.endLine !== candidate.endLine
    || existing.sourceIdentity !== candidate.sourceIdentity
  ) return false
  return existing.origin === "file"
    || candidate.origin === "file"
    || existing.scopeId === candidate.scopeId
}

export function reviewCommentLocation(comment: ReviewComment): string {
  const side = comment.side === "left" ? "L" : "R"
  return comment.startLine === comment.endLine
    ? `${side}${comment.startLine}`
    : `${side}${comment.startLine}–${side}${comment.endLine}`
}

export interface ReviewCommentTurnPayload {
  trustedText?: string
  /**
   * 源码快照作为独立的文本块发送，与评论分开：快照是数据不是指令，由 trustedText 的 instruction 声明。
   */
  snapshotText?: string
}

/** comment 与源码快照分成两条 Text，并只用稳定 commentId 关联。 */
export function buildReviewCommentTurnPayload(
  comments: readonly ReviewComment[],
  locale: AppLocale,
): ReviewCommentTurnPayload {
  if (!comments.length) return {}
  return {
    trustedText: stringifyTurnText(REVIEW_COMMENT_TEXT_TYPE, {
      instruction: getReviewCommentInstruction(locale),
      comments: comments.map((item) => ({
        commentId: item.id,
        path: item.path,
        side: item.side,
        startLine: item.startLine,
        endLine: item.endLine,
        comment: item.comment,
      })),
    }),
    snapshotText: stringifyTurnText(REVIEW_SNAPSHOT_TEXT_TYPE, {
      comments: comments.map((item) => ({
        commentId: item.id,
        path: item.path,
        side: item.side,
        startLine: item.startLine,
        endLine: item.endLine,
        snapshot: item.snapshot,
        sourceIdentity: item.sourceIdentity,
        scopeId: item.scopeId,
        contextIdentity: item.contextIdentity,
      })),
    }),
  }
}

/**
 * 从已发送的评论与快照文本还原行评论，供历史里的用户气泡显示；任一段不是本模块产生的文本时返回 null。
 * 来源按 scopeId 判断（文件查看器的评论是 `file:<path>`），创建时间取所在用户消息的时间。
 */
export function reviewCommentsFromTurnPayload(
  trustedText: string,
  snapshotText: string,
  createdAt: number,
): ReviewComment[] | null {
  const trusted = parseTypedTurnText(trustedText, REVIEW_COMMENT_TEXT_TYPE) as { comments?: { commentId: string; comment: string }[] } | null
  const context = parseTypedTurnText(snapshotText, REVIEW_SNAPSHOT_TEXT_TYPE) as {
    comments?: (Omit<ReviewComment, "id" | "origin" | "comment" | "createdAt"> & { commentId: string })[]
  } | null
  if (!Array.isArray(trusted?.comments) || !Array.isArray(context?.comments)) return null
  const texts = new Map(trusted.comments.map((item) => [item.commentId, item.comment]))
  return context.comments.map(({ commentId, ...item }) => ({
    ...item,
    id: commentId,
    origin: item.scopeId.startsWith("file:") ? "file" : "review",
    comment: texts.get(commentId) ?? "",
    createdAt,
  }))
}
