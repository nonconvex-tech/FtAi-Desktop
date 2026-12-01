/**
 * 批注的增删改与发给 AI，两种产物共用一份规则：
 * - 要发给 AI 的操作先确认有可发的对话，没有就提示且不落盘，避免批注已改状态却没发出去；
 * - 批量发送只提交界面上看到的待发批注（按 id），不连带别处新写的；
 * - 「仅记录」的追问不重开已解决的批注，发给 AI 的追问才重开，等 AI 处理。
 * 每个操作返回是否成功，调用方据此决定是否清空输入框，失败时用户写的内容不丢。
 * 纯工厂，不依赖 React 与应用运行时，按依赖替身测试。
 */
import type { ArtifactCommentAnchor, ArtifactCommentThread } from '../../types.ts'
import type { ArtifactsClientBridge } from '../remote-store.ts'

export type CommentBridge = Pick<
  ArtifactsClientBridge,
  'createComment' | 'submitComments' | 'updateCommentDraft' | 'replyComment' | 'setCommentStatus' | 'deleteComment'
>

export interface CommentActionDeps {
  readonly bridge: CommentBridge
  readonly artifactId: string
  /** 批注发去的对话：当前对话优先，其次是产物所属对话；都没有时不能发给 AI。 */
  targetSessionId(): string | null
  sendMessage(sessionId: string, text: string): Promise<unknown>
  format(threads: readonly ArtifactCommentThread[]): string
  /** `key` 是本插件文案键（如 `comments.noSession`），由调用方翻译后提示。 */
  notify(type: 'success' | 'error', key: string, params?: Record<string, unknown>): void
  warn(message: string, details: Record<string, unknown>): void
  reload(): Promise<void>
  setDispatching(value: boolean): void
  isDispatching(): boolean
  drafts(): readonly ArtifactCommentThread[]
  onCreated(thread: ArtifactCommentThread): void
  onDeleted(commentId: string): void
}

export interface CommentActions {
  create(anchor: ArtifactCommentAnchor, body: string, sendNow: boolean): Promise<boolean>
  sendAllDrafts(): Promise<boolean>
  sendDraft(commentId: string): Promise<boolean>
  updateDraft(commentId: string, body: string): Promise<boolean>
  reply(commentId: string, body: string, sendToAi: boolean): Promise<boolean>
  setStatus(commentId: string, status: 'open' | 'resolved'): Promise<boolean>
  remove(commentId: string): Promise<boolean>
}

export function createCommentActions(deps: CommentActionDeps): CommentActions {
  const { bridge, artifactId } = deps

  const requireSession = (): boolean => {
    if (deps.targetSessionId()) return true
    deps.notify('error', 'comments.noSession')
    return false
  }

  const dispatch = (threads: readonly ArtifactCommentThread[]) => {
    if (threads.length === 0) return
    const sessionId = deps.targetSessionId()
    if (!sessionId) {
      deps.notify('error', 'comments.noSession')
      return
    }
    deps.notify('success', 'comments.dispatched', { count: threads.length })
    // 普通发送要等模型整轮结束才 resolve：批注落盘后异步投递，不阻塞审阅界面继续操作
    void deps.sendMessage(sessionId, deps.format(threads)).catch((error: unknown) => {
      deps.warn('dispatch artifact comments to chat failed', { artifactId, error })
      deps.notify('error', 'comments.actionFailed')
    })
  }

  const attempt = async (
    label: string,
    details: Record<string, unknown>,
    work: () => Promise<void>,
  ): Promise<boolean> => {
    try {
      await work()
      return true
    } catch (error) {
      deps.warn(label, { artifactId, ...details, error })
      deps.notify('error', 'comments.actionFailed')
      return false
    }
  }

  /** 发给 AI 期间置 dispatching，按钮随之禁用，防止重复发送。 */
  const withDispatching = async (sending: boolean, work: () => Promise<boolean>): Promise<boolean> => {
    if (!sending) return work()
    deps.setDispatching(true)
    try {
      return await work()
    } finally {
      deps.setDispatching(false)
    }
  }

  const submit = (commentIds: string[]) =>
    withDispatching(true, () =>
      attempt('submit artifact comments failed', { commentIds }, async () => {
        const submitted = await bridge.submitComments(artifactId, commentIds)
        await deps.reload()
        dispatch(submitted)
      }),
    )

  return {
    async create(anchor, body, sendNow) {
      if (sendNow && !requireSession()) return false
      return withDispatching(sendNow, () =>
        attempt('create artifact comment failed', {}, async () => {
          const created = await bridge.createComment(artifactId, {
            anchor,
            body,
            status: sendNow ? 'open' : 'draft',
          })
          deps.onCreated(created)
          await deps.reload()
          if (sendNow) dispatch([created])
        }),
      )
    },

    async sendAllDrafts() {
      const drafts = deps.drafts()
      if (drafts.length === 0 || deps.isDispatching()) return false
      if (!requireSession()) return false
      return submit(drafts.map((item) => item.id))
    },

    async sendDraft(commentId) {
      if (deps.isDispatching()) return false
      if (!requireSession()) return false
      return submit([commentId])
    },

    updateDraft(commentId, body) {
      return attempt('update artifact comment draft failed', { commentId }, async () => {
        await bridge.updateCommentDraft(artifactId, commentId, body)
        await deps.reload()
      })
    },

    async reply(commentId, body, sendToAi) {
      if (sendToAi && !requireSession()) return false
      return withDispatching(sendToAi, () =>
        attempt('reply artifact comment failed', { commentId }, async () => {
          const updated = await bridge.replyComment(artifactId, commentId, body, sendToAi ? true : undefined)
          await deps.reload()
          if (sendToAi) dispatch([updated])
        }),
      )
    },

    setStatus(commentId, status) {
      return attempt('set artifact comment status failed', { commentId, status }, async () => {
        await bridge.setCommentStatus(artifactId, commentId, status)
        await deps.reload()
      })
    },

    remove(commentId) {
      return attempt('delete artifact comment failed', { commentId }, async () => {
        await bridge.deleteComment(artifactId, commentId)
        deps.onDeleted(commentId)
        await deps.reload()
      })
    },
  }
}
