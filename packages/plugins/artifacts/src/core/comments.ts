import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AnchorElementSnapshot,
  ArtifactCommentAnchor,
  ArtifactCommentMessage,
  ArtifactCommentStatus,
  ArtifactCommentThread,
  CreateArtifactCommentInput,
} from '../types.ts'
import { writeFileAtomically } from './blobs.ts'
import { ArtifactError } from './security.ts'
import type { ArtifactStore } from './store.ts'

/** 批注子存储配额与截断限制，防止单实例批注膨胀或超长片段撑爆模型上下文。 */
export const COMMENT_LIMITS = {
  maxThreadsPerArtifact: 200,
  maxMessagesPerThread: 50,
  maxBodyLength: 4_000,
  maxExcerptLength: 80,
  maxOuterHtmlLength: 300,
  maxSelectorLength: 200,
  maxAreaElements: 4,
  maxQuoteLength: 500,
  maxQuoteContextLength: 64,
  maxHeadingLength: 160,
} as const

interface CommentsFile {
  readonly schemaVersion: 1
  readonly nextNumber: number
  readonly threads: ArtifactCommentThread[]
}

const ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

function createId(prefix: 'cmt' | 'msg'): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function sanitizeBody(body: string): string {
  if (typeof body !== 'string') {
    throw new ArtifactError('invalid_comment_body', 'Comment body must be a string')
  }
  const trimmed = body.trim()
  if (!trimmed) {
    throw new ArtifactError('invalid_comment_body', 'Comment body cannot be empty')
  }
  if (trimmed.length > COMMENT_LIMITS.maxBodyLength) {
    throw new ArtifactError(
      'comment_body_too_large',
      `Comment body exceeds ${String(COMMENT_LIMITS.maxBodyLength)} characters`,
      { length: trimmed.length, max: COMMENT_LIMITS.maxBodyLength },
    )
  }
  return trimmed
}

function sanitizeSnapshot(raw: AnchorElementSnapshot | undefined): AnchorElementSnapshot | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const tag = typeof raw.tag === 'string' ? raw.tag.trim().toLowerCase().slice(0, 32) : ''
  if (!tag) return undefined
  const selector =
    typeof raw.selector === 'string' && raw.selector.trim()
      ? raw.selector.trim().slice(0, COMMENT_LIMITS.maxSelectorLength)
      : undefined
  const excerpt =
    typeof raw.excerpt === 'string' && raw.excerpt.trim()
      ? raw.excerpt.trim().replace(/\s+/g, ' ').slice(0, COMMENT_LIMITS.maxExcerptLength)
      : undefined
  const outerHtmlSnippet =
    typeof raw.outerHtmlSnippet === 'string' && raw.outerHtmlSnippet.trim()
      ? raw.outerHtmlSnippet.trim().slice(0, COMMENT_LIMITS.maxOuterHtmlLength)
      : undefined
  return {
    tag,
    ...(selector ? { selector } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(outerHtmlSnippet ? { outerHtmlSnippet } : {}),
  }
}

function clampCoord(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ArtifactError('invalid_comment_anchor', `Anchor coordinate "${field}" must be a finite number`)
  }
  return Math.round(Math.max(0, Math.min(4096, value)) * 10) / 10
}

function sanitizeAnchor(anchor: ArtifactCommentAnchor): ArtifactCommentAnchor {
  if (!anchor || typeof anchor !== 'object') {
    throw new ArtifactError('invalid_comment_anchor', 'Comment anchor is required')
  }
  if (anchor.kind === 'text-quote') {
    if (typeof anchor.sectionId !== 'string' || !ITEM_ID_PATTERN.test(anchor.sectionId)) {
      throw new ArtifactError('invalid_comment_anchor', `Invalid anchor sectionId: ${JSON.stringify(anchor.sectionId)}`)
    }
    const exact = typeof anchor.exact === 'string'
      ? anchor.exact.replace(/\s+/g, ' ').trim().slice(0, COMMENT_LIMITS.maxQuoteLength)
      : ''
    if (!exact) {
      throw new ArtifactError('invalid_comment_anchor', 'Text-quote anchor requires non-empty exact text')
    }
    const prefix = typeof anchor.prefix === 'string' && anchor.prefix.trim()
      ? anchor.prefix.replace(/\s+/g, ' ').trim().slice(-COMMENT_LIMITS.maxQuoteContextLength)
      : undefined
    const suffix = typeof anchor.suffix === 'string' && anchor.suffix.trim()
      ? anchor.suffix.replace(/\s+/g, ' ').trim().slice(0, COMMENT_LIMITS.maxQuoteContextLength)
      : undefined
    const blockIndex = typeof anchor.blockIndex === 'number' && Number.isInteger(anchor.blockIndex) && anchor.blockIndex >= 0
      ? anchor.blockIndex
      : undefined
    return {
      kind: 'text-quote',
      sectionId: anchor.sectionId,
      exact,
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
      ...(blockIndex !== undefined ? { blockIndex } : {}),
    }
  }
  if (anchor.kind === 'section') {
    if (typeof anchor.sectionId !== 'string' || !ITEM_ID_PATTERN.test(anchor.sectionId)) {
      throw new ArtifactError('invalid_comment_anchor', `Invalid anchor sectionId: ${JSON.stringify(anchor.sectionId)}`)
    }
    const heading = typeof anchor.heading === 'string' && anchor.heading.trim()
      ? anchor.heading.replace(/\s+/g, ' ').trim().slice(0, COMMENT_LIMITS.maxHeadingLength)
      : undefined
    return {
      kind: 'section',
      sectionId: anchor.sectionId,
      ...(heading ? { heading } : {}),
    }
  }
  if (typeof anchor.slideId !== 'string' || !ITEM_ID_PATTERN.test(anchor.slideId)) {
    throw new ArtifactError('invalid_comment_anchor', `Invalid anchor slideId: ${JSON.stringify(anchor.slideId)}`)
  }
  if (anchor.kind === 'slide') {
    return { kind: 'slide', slideId: anchor.slideId }
  }
  if (anchor.kind === 'point') {
    const element = sanitizeSnapshot(anchor.element)
    return {
      kind: 'point',
      slideId: anchor.slideId,
      x: clampCoord(anchor.x, 'x'),
      y: clampCoord(anchor.y, 'y'),
      ...(element ? { element } : {}),
    }
  }
  if (anchor.kind === 'area') {
    const x = clampCoord(anchor.x, 'x')
    const y = clampCoord(anchor.y, 'y')
    const w = clampCoord(anchor.w, 'w')
    const h = clampCoord(anchor.h, 'h')
    if (w <= 0 || h <= 0) {
      throw new ArtifactError('invalid_comment_anchor', 'Area anchor width and height must be positive')
    }
    const elements = Array.isArray(anchor.elements)
      ? anchor.elements
          .map((item) => sanitizeSnapshot(item))
          .filter((item): item is AnchorElementSnapshot => item !== undefined)
          .slice(0, COMMENT_LIMITS.maxAreaElements)
      : []
    return {
      kind: 'area',
      slideId: anchor.slideId,
      x,
      y,
      w,
      h,
      ...(elements.length > 0 ? { elements } : {}),
    }
  }
  throw new ArtifactError('invalid_comment_anchor', 'Unsupported comment anchor kind')
}

function emptyFile(): CommentsFile {
  return { schemaVersion: 1, nextNumber: 1, threads: [] }
}

/**
 * 通用文档产物批注子存储：
 * - 独立落盘在 `$FTAI_HOST_HOME/artifacts/<uuid>/comments.json`，不污染 `project/`；
 * - 复用 `ArtifactStore.runExclusive` 串行写锁与原子落盘；
 * - 维护 `draft -> open -> resolved` 线程状态机，并通过 `artifact/comments-changed` 推送界面刷新。
 */
export class ArtifactCommentStore {
  constructor(private readonly store: ArtifactStore) {}

  private commentsPath(artifactId: string): string {
    return join(this.store.instanceDir(artifactId), 'comments.json')
  }

  private readUnlocked(artifactId: string): CommentsFile {
    const filePath = this.commentsPath(artifactId)
    if (!existsSync(filePath)) return emptyFile()
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<CommentsFile>
      const threads = Array.isArray(parsed.threads) ? parsed.threads : []
      const maxNum = threads.reduce((acc, item) => Math.max(acc, typeof item.number === 'number' ? item.number : 0), 0)
      const nextNumber = typeof parsed.nextNumber === 'number' && parsed.nextNumber > maxNum ? parsed.nextNumber : maxNum + 1
      return { schemaVersion: 1, nextNumber, threads }
    } catch {
      return emptyFile()
    }
  }

  private writeUnlocked(artifactId: string, sessionId: string | undefined, data: CommentsFile): void {
    writeFileAtomically(this.commentsPath(artifactId), JSON.stringify(data, null, 2))
    let unresolvedCount = 0
    let draftCount = 0
    for (const thread of data.threads) {
      if (thread.status !== 'resolved') unresolvedCount += 1
      if (thread.status === 'draft') draftCount += 1
    }
    this.store.emitEvent({
      kind: 'artifact/comments-changed',
      artifactId,
      ...(sessionId ? { sessionId } : {}),
      unresolvedCount,
      draftCount,
    })
  }

  /**
   * 列出批注线程。
   * `includeDrafts: false` 专供模型工具使用：未点击「发送给 AI」的本地草稿绝不提前暴露给模型。
   */
  list(
    artifactId: string,
    options: { readonly status?: ArtifactCommentStatus | 'all'; readonly includeDrafts?: boolean } = {},
  ): ArtifactCommentThread[] {
    this.store.getMeta(artifactId)
    const { threads } = this.readUnlocked(artifactId)
    const includeDrafts = options.includeDrafts ?? true
    const status = options.status ?? 'all'
    return threads
      .filter((thread) => {
        if (!includeDrafts && thread.status === 'draft') return false
        if (status === 'all') return true
        return thread.status === status
      })
      .sort((a, b) => a.number - b.number)
  }

  async create(artifactId: string, input: CreateArtifactCommentInput): Promise<ArtifactCommentThread> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      if (data.threads.length >= COMMENT_LIMITS.maxThreadsPerArtifact) {
        throw new ArtifactError(
          'comment_limit_exceeded',
          `Artifact cannot exceed ${String(COMMENT_LIMITS.maxThreadsPerArtifact)} comment threads`,
          { max: COMMENT_LIMITS.maxThreadsPerArtifact },
        )
      }
      const anchor = sanitizeAnchor(input.anchor)
      const body = sanitizeBody(input.body)
      const status: 'draft' | 'open' = input.status === 'open' ? 'open' : 'draft'
      const now = new Date().toISOString()
      const thread: ArtifactCommentThread = {
        id: createId('cmt'),
        number: data.nextNumber,
        status,
        anchor,
        messages: [
          {
            id: createId('msg'),
            author: 'user',
            body,
            createdAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      }
      const next: CommentsFile = {
        schemaVersion: 1,
        nextNumber: data.nextNumber + 1,
        threads: [...data.threads, thread],
      }
      this.writeUnlocked(artifactId, meta.sessionId, next)
      return thread
    })
  }

  /** 更新尚未发送的草稿正文（仅允许修改 `draft` 线程的首条用户消息）。 */
  async updateDraft(artifactId: string, commentId: string, body: string): Promise<ArtifactCommentThread> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      const idx = data.threads.findIndex((item) => item.id === commentId)
      if (idx < 0) {
        throw new ArtifactError('comment_not_found', `Comment not found: "${commentId}"`, { comment_id: commentId })
      }
      const existing = data.threads[idx]!
      if (existing.status !== 'draft') {
        throw new ArtifactError('comment_not_draft', 'Only draft comments can be edited in place', {
          comment_id: commentId,
          status: existing.status,
        })
      }
      const nextBody = sanitizeBody(body)
      const now = new Date().toISOString()
      const first = existing.messages[0]
      const nextMessages: ArtifactCommentMessage[] = first
        ? [{ ...first, body: nextBody }, ...existing.messages.slice(1)]
        : [{ id: createId('msg'), author: 'user', body: nextBody, createdAt: now }]
      const updated: ArtifactCommentThread = {
        ...existing,
        messages: nextMessages,
        updatedAt: now,
      }
      const nextThreads = [...data.threads]
      nextThreads[idx] = updated
      this.writeUnlocked(artifactId, meta.sessionId, { ...data, threads: nextThreads })
      return updated
    })
  }

  /**
   * 批量或单条提交待发草稿：将目标 `draft` 线程统一流转为 `open`，返回本次被提交的线程列表。
   */
  async submitDrafts(artifactId: string, commentIds?: readonly string[]): Promise<ArtifactCommentThread[]> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      const targetIds = commentIds && commentIds.length > 0 ? new Set(commentIds) : null
      const now = new Date().toISOString()
      const submitted: ArtifactCommentThread[] = []
      const nextThreads = data.threads.map((thread) => {
        if (thread.status !== 'draft') return thread
        if (targetIds && !targetIds.has(thread.id)) return thread
        const opened: ArtifactCommentThread = {
          ...thread,
          status: 'open',
          updatedAt: now,
        }
        submitted.push(opened)
        return opened
      })
      if (submitted.length > 0) {
        this.writeUnlocked(artifactId, meta.sessionId, { ...data, threads: nextThreads })
      }
      return submitted.sort((a, b) => a.number - b.number)
    })
  }

  /**
   * 在指定线程追加一条用户追问或 AI 回复：
   * - `assistant` 且 `resolve: true` → 置为 `resolved` 并记录当前 `meta.version`；
   * - `user` 在 `resolved` 线程追问或显式 `reopen: true` → 自动重新打开为 `open`；
   * - `user` 对 `draft` 追问不会破坏草稿态（除非显式 `reopen: true`）。
   */
  async addReply(
    artifactId: string,
    commentId: string,
    input: {
      readonly author: 'user' | 'assistant'
      readonly body: string
      readonly resolve?: boolean
      readonly reopen?: boolean
    },
  ): Promise<{ readonly thread: ArtifactCommentThread; readonly version: number }> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      const idx = data.threads.findIndex((item) => item.id === commentId)
      if (idx < 0) {
        throw new ArtifactError('comment_not_found', `Comment not found: "${commentId}"`, { comment_id: commentId })
      }
      const existing = data.threads[idx]!
      if (input.author === 'assistant' && existing.status === 'draft') {
        throw new ArtifactError(
          'comment_not_submitted',
          `Comment "${commentId}" is still an unsubmitted draft`,
          { comment_id: commentId },
        )
      }
      if (existing.messages.length >= COMMENT_LIMITS.maxMessagesPerThread) {
        throw new ArtifactError(
          'comment_message_limit_exceeded',
          `Comment thread cannot exceed ${String(COMMENT_LIMITS.maxMessagesPerThread)} messages`,
          { comment_id: commentId, max: COMMENT_LIMITS.maxMessagesPerThread },
        )
      }

      const body = sanitizeBody(input.body)
      const now = new Date().toISOString()
      const resolveNow = Boolean(input.resolve)
      let nextStatus: ArtifactCommentStatus = existing.status
      if (resolveNow) {
        nextStatus = 'resolved'
      } else if (input.reopen || (input.author === 'user' && existing.status === 'resolved')) {
        nextStatus = 'open'
      }

      const message: ArtifactCommentMessage = {
        id: createId('msg'),
        author: input.author,
        body,
        createdAt: now,
        ...(resolveNow ? { resolvedAtVersion: meta.version } : {}),
      }
      const updated: ArtifactCommentThread = {
        ...existing,
        status: nextStatus,
        messages: [...existing.messages, message],
        updatedAt: now,
      }
      const nextThreads = [...data.threads]
      nextThreads[idx] = updated
      this.writeUnlocked(artifactId, meta.sessionId, { ...data, threads: nextThreads })
      return { thread: updated, version: meta.version }
    })
  }

  /** 手动切换线程状态（如用户点击「重新打开」或手动标记解决）。 */
  async setStatus(artifactId: string, commentId: string, status: 'open' | 'resolved'): Promise<ArtifactCommentThread> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      const idx = data.threads.findIndex((item) => item.id === commentId)
      if (idx < 0) {
        throw new ArtifactError('comment_not_found', `Comment not found: "${commentId}"`, { comment_id: commentId })
      }
      const existing = data.threads[idx]!
      if (existing.status === status) return existing
      const updated: ArtifactCommentThread = {
        ...existing,
        status,
        updatedAt: new Date().toISOString(),
      }
      const nextThreads = [...data.threads]
      nextThreads[idx] = updated
      this.writeUnlocked(artifactId, meta.sessionId, { ...data, threads: nextThreads })
      return updated
    })
  }

  async delete(artifactId: string, commentId: string): Promise<boolean> {
    return this.store.runExclusive(artifactId, async () => {
      const meta = this.store.getMeta(artifactId)
      const data = this.readUnlocked(artifactId)
      const nextThreads = data.threads.filter((item) => item.id !== commentId)
      if (nextThreads.length === data.threads.length) return false
      this.writeUnlocked(artifactId, meta.sessionId, { ...data, threads: nextThreads })
      return true
    })
  }
}
