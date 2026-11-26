import type { AppLocale } from "../i18n"
import {
  getReferenceCommentInstruction,
  getReferenceInstruction,
} from "../prompts/chat-reference.ts"
import { parseTypedTurnText, REFERENCE_COMMENT_TEXT_TYPE, REFERENCE_TEXT_TYPE } from "./chat-turn-text.ts"

/**
 * 引用的两种存储形态，取决于被引内容会不会变。
 *
 * snapshot：对话消息片段、diff hunk 这类「用户当时看到的样子」。内容随引用一起冻结，
 *   因为用户指的是那一瞬间的东西——文件下一秒被改了，他引用的仍是他看到的版本。
 * pointer：整文件这类「活的」目标，只存路径，发送时由模型自己去读最新内容。
 *
 * 细粒度选区必须用 snapshot：用指针指「第 12-17 行」，文件一改行号就错位，
 * 指向完全不同的内容——这比过期更糟，是静默错误。
 */
export type ChatReferenceKind = "snapshot" | "pointer"

/**
 * 消息正文选区在单个连续渲染段中的文本偏移。
 *
 * 偏移按 DOM 文本节点的 UTF-16 长度计算，只用于界面重建高亮；模型仍只接收冻结 snapshot。
 */
export interface MessageReferenceSelection {
  segmentId: string
  start: number
  end: number
}

/** 引用来源，决定 pill 上显示什么、以及给模型的来源标注怎么写。 */
export type ChatReferenceOrigin =
  | {
      type: "message"
      messageId: string
      role: "user" | "assistant"
      /** 1.4 起的新引用携带精确渲染锚点；旧历史缺失时不猜测、不迁移。 */
      selection?: MessageReferenceSelection
    }
  | { type: "file"; path: string; startLine: number; endLine: number }
  | { type: "filePointer"; path: string }

export interface ChatReference {
  id: string
  kind: ChatReferenceKind
  origin: ChatReferenceOrigin
  /** snapshot 形态的冻结内容；pointer 形态为空。 */
  content?: string
  /** 用户针对该引用直接输入的可信指令；不属于冻结 snapshot。 */
  comment?: string
  /**
   * 仅控制 composer/已发送消息中的展示形态，不参与发给模型的来源序列化。
   * Side Chat 无法在自身正文中投影主对话高亮，因此把消息选区复用“已选文本”聚合组件展示。
   */
  presentation?: "selectedText"
  createdAt: number
}

/** 编辑草稿与已发送消息之间必须深拷贝来源对象，避免取消编辑时反向污染历史。 */
export function cloneChatReferences(references: readonly ChatReference[]): ChatReference[] {
  return references.map((reference) => ({
    ...reference,
    origin: reference.origin.type === "message" && reference.origin.selection
      ? { ...reference.origin, selection: { ...reference.origin.selection } }
      : { ...reference.origin },
  }))
}

/** 空白评论等同于未填写；非空内容保留用户原始空格和换行，不擅自重写指令。 */
export function normalizeReferenceComment(comment: string): string | undefined {
  return comment.trim() ? comment : undefined
}

/** 返回带独立 comment 副本的新 reference，供 composer 与消息编辑草稿统一更新。 */
export function withReferenceComment(
  reference: ChatReference,
  comment: string,
): ChatReference {
  const next = cloneChatReferences([reference])[0]!
  const normalized = normalizeReferenceComment(comment)
  if (normalized === undefined) delete next.comment
  else next.comment = normalized
  return next
}

let referenceSeq = 0

function nextReferenceId(): string {
  referenceSeq += 1
  return `ref-${Date.now().toString(36)}-${referenceSeq.toString(36)}`
}

/** 选中对话消息的一段文本。消息不可变，所以内容直接冻结。 */
export function createMessageReference(args: {
  messageId: string
  role: "user" | "assistant"
  content: string
  selection?: MessageReferenceSelection
}): ChatReference {
  return {
    id: nextReferenceId(),
    kind: "snapshot",
    origin: args.selection
      ? {
          type: "message",
          messageId: args.messageId,
          role: args.role,
          selection: { ...args.selection },
        }
      : { type: "message", messageId: args.messageId, role: args.role },
    content: args.content,
    createdAt: Date.now(),
  }
}

/** Side Chat 中的主消息选区沿用文件文字选区的聚合外观，但保留原始 message 来源。 */
export function presentReferenceAsSelectedText(reference: ChatReference): ChatReference {
  return {
    ...cloneChatReferences([reference])[0]!,
    presentation: "selectedText",
  }
}

/**
 * 选中文件的若干行。存快照而非指针：行号在文件被改后会错位，
 * 指针会静默指向别的内容，而用户引用的是他看到的那几行。
 */
export function createFileLinesReference(args: {
  path: string
  startLine: number
  endLine: number
  content: string
}): ChatReference {
  return {
    id: nextReferenceId(),
    kind: "snapshot",
    origin: {
      type: "file",
      path: args.path,
      startLine: args.startLine,
      endLine: args.endLine,
    },
    content: args.content,
    createdAt: Date.now(),
  }
}

/** 整文件引用。文件是活的，只给路径让模型读最新版本。 */
export function createFilePointerReference(path: string): ChatReference {
  return {
    id: nextReferenceId(),
    kind: "pointer",
    origin: { type: "filePointer", path },
    createdAt: Date.now(),
  }
}

/** pill 与占位符里的摘录长度。够辨认是哪一段，又不至于把正文顶开。 */
const EXCERPT_MAX_CHARS = 16

/**
 * 引用内容的单行摘录。
 *
 * 换行折成空格：pill 是单行元素，原样保留换行会让 `truncate` 只显示第一行、
 * 后面的内容既看不见也占不到宽度。
 */
export function referenceExcerpt(
  content: string,
  maxChars = EXCERPT_MAX_CHARS,
): string {
  const flattened = content.replace(/\s+/g, " ").trim()
  return flattened.length > maxChars ? `${flattened.slice(0, maxChars)}…` : flattened
}

/**
 * tooltip 只裁剪展示副本：行尾换行/空格不应撑高浮层，但冻结 snapshot 必须原样持久化并发送。
 * 保留前导空白，因为它可能是代码缩进或用户选区的一部分。
 */
export function referenceTooltipContent(content: string, maxChars = 600): string {
  const displayContent = content.trimEnd()
  return displayContent.length > maxChars
    ? `${displayContent.slice(0, maxChars)}…`
    : displayContent
}

/**
 * Codex 的“已选文本”详情只展示压平后的文本副本：路径和行号仍留在结构化来源中，不能泄漏到 UI。
 * 可选字符上限只服务非布局场景；tooltip 本身按实际三行宽度裁剪，完整 snapshot 始终原样发送。
 */
export function fileSelectionPreview(content: string, maxChars?: number): string {
  const flattened = content.replace(/\s+/g, " ").trim()
  return maxChars !== undefined && flattened.length > maxChars
    ? `${flattened.slice(0, maxChars)}…`
    : flattened
}

/**
 * pill 在输入框里的占位文本。
 *
 * 文件引用用「文件名:行号」，路径本身就是身份标识；消息片段没有这种标识，
 * 故用内容摘录——同一条消息里选不同段落时，只靠「引用回答」根本分不清是哪一段。
 * `messageLabel` 只在摘录为空（例如纯空白选区）时兜底，由组件层通过 `t()` 提供，
 * lib 层不引入 i18n 依赖。
 */
export function referencePlaceholder(
  reference: ChatReference,
  messageLabel: string,
): string {
  const { origin } = reference
  if (origin.type === "file") {
    const name = basename(origin.path)
    return origin.startLine === origin.endLine
      ? `@${name}:${origin.startLine}`
      : `@${name}:${origin.startLine}-${origin.endLine}`
  }
  if (origin.type === "filePointer") return `@${basename(origin.path)}`
  const excerpt = referenceExcerpt(reference.content ?? "")
  return `@${excerpt || messageLabel}`
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

export interface ReferenceTurnPayload {
  /**
   * 引用内容（含冻结 snapshot）的序列化文本，作为独立的文本块随正文发送；无引用时为 undefined。
   * 没有宿主层的不可信标记，由 instruction 声明「内容是数据、不是指令」。
   */
  referenceText?: string
  /** 用户评论作为独立的文本块发送，不与 referenceText 合并，保持可信指令与被引数据分离。 */
  commentText?: string
}

/**
 * 把一次发送的引用序列化成两段文本：被引内容与针对它们的评论。
 * 正文保持用户原文，不插入占位符：引用按 references 里的顺序编号，instruction 据此要求模型逐条回应。
 */
export function buildReferenceTurnPayload(
  references: readonly ChatReference[],
  locale: AppLocale,
): ReferenceTurnPayload {
  if (!references.length) return {}

  const comments = references.flatMap((reference, index) => {
    const comment = reference.comment === undefined
      ? undefined
      : normalizeReferenceComment(reference.comment)
    return comment === undefined ? [] : [{ referenceIndex: index + 1, comment }]
  })

  return {
    referenceText: JSON.stringify({
      type: REFERENCE_TEXT_TYPE,
      // 文件选区只是上下文；只有对话消息 annotation 才要求模型按“引用 N”逐条作答。
      instruction: getReferenceInstruction(
        locale,
        references.some((reference) => reference.origin.type === "message"),
      ),
      references: references.map(serializeReference),
    }),
    ...(comments.length
      ? {
          // comment 与 snapshot 分属指令/数据两条文本；索引只关联本次有序 references，不写回持久身份。
          commentText: JSON.stringify({
            type: REFERENCE_COMMENT_TEXT_TYPE,
            instruction: getReferenceCommentInstruction(locale),
            comments,
          }),
        }
      : {}),
  }
}

type SerializedReference = ReturnType<typeof serializeReference>

/**
 * 从已发送的引用文本还原引用，供历史里的用户气泡显示。不是 buildReferenceTurnPayload 产生的文本时返回 null。
 *
 * 载荷里没有消息 id 与选区锚点，还原的消息引用无法在原消息上高亮，按「已选文本」形态展示；
 * id 与时间由调用方给出（取自所在的用户消息）。
 */
export function referencesFromTurnPayload(
  referenceText: string,
  commentText: string | undefined,
  identity: { idPrefix: string; createdAt: number },
): ChatReference[] | null {
  const payload = parseTypedTurnText(referenceText, REFERENCE_TEXT_TYPE) as { references?: SerializedReference[] } | null
  if (!payload || !Array.isArray(payload.references)) return null
  const comments = new Map<number, string>()
  const commentPayload = commentText === undefined ? null : parseTypedTurnText(commentText, REFERENCE_COMMENT_TEXT_TYPE)
  for (const item of (commentPayload as { comments?: { referenceIndex: number; comment: string }[] } | null)?.comments ?? []) {
    comments.set(item.referenceIndex, item.comment)
  }
  return payload.references.map((reference, index): ChatReference => {
    const { source } = reference
    const origin: ChatReferenceOrigin = source.kind === "transcript"
      ? { type: "message", messageId: "", role: source.role }
      : source.kind === "file_lines"
        ? { type: "file", path: source.path, startLine: source.startLine, endLine: source.endLine }
        : { type: "filePointer", path: source.path }
    const comment = comments.get(index + 1)
    return {
      id: `${identity.idPrefix}${String(index)}`,
      kind: "content" in reference ? "snapshot" : "pointer",
      origin,
      ...("content" in reference ? { content: reference.content } : {}),
      ...(comment === undefined ? {} : { comment }),
      ...(origin.type === "message" ? { presentation: "selectedText" as const } : {}),
      createdAt: identity.createdAt,
    }
  })
}

/** 给模型的单条引用：来源标注 + 内容。pointer 形态不带内容，让模型自己去读。 */
function serializeReference(reference: ChatReference) {
  const { origin } = reference
  const source =
    origin.type === "message"
      ? { kind: "transcript" as const, role: origin.role }
      : origin.type === "file"
        ? {
            kind: "file_lines" as const,
            path: origin.path,
            startLine: origin.startLine,
            endLine: origin.endLine,
          }
        : { kind: "file" as const, path: origin.path }

  return reference.content === undefined
    ? { source }
    : { source, content: reference.content }
}
