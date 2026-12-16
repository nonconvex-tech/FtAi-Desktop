import type {} from '@ftai/plugin-artifacts/remote'
import type { ReconnectingStream } from '@ftai/plugin-sdk/remote'
import type { Context } from 'cordis'
import type { AppLogger } from '@ftai/plugin-sdk/app'
import type {
  ArtifactCommentStatus,
  ArtifactCommentThread,
  ArtifactDocumentPatchResult,
  ArtifactDocxExport,
  ArtifactEvent,
  ArtifactHtmlExport,
  ArtifactMarkdownExport,
  ArtifactMeta,
  ArtifactSummary,
  ArtifactTextPatchResult,
  ArtifactWatchFrame,
  CreateArtifactCommentInput,
  DocumentSnapshot,
  DocumentVisualSnapshot,
  SlidesSnapshot,
} from '../types.ts'

type ArtifactsRemoteApi = Context['remote']['ftaiArtifacts']

export interface ArtifactsClientBridge {
  isConnected(): boolean
  subscribeConnection(listener: () => void): () => void
  subscribeEvents(listener: (event: ArtifactEvent) => void): () => void
  getMeta(artifactId: string): Promise<ArtifactMeta>
  listBySession(sessionId: string): Promise<ArtifactSummary[]>
  renameArtifact(artifactId: string, title: string): Promise<ArtifactMeta>
  readSlidesSnapshot(artifactId: string): Promise<SlidesSnapshot>
  exportStandaloneHtml(artifactId: string): Promise<ArtifactHtmlExport>
  readDocumentSnapshot(artifactId: string): Promise<DocumentSnapshot>
  patchDocumentBlock(
    artifactId: string,
    baseVersion: number,
    sectionId: string,
    startLine: number,
    endLine: number,
    newMarkdown: string,
    expectedSlice?: string,
  ): Promise<ArtifactDocumentPatchResult>
  writeDocumentSection(
    artifactId: string,
    baseVersion: number,
    sectionId: string,
    markdown: string,
  ): Promise<ArtifactDocumentPatchResult>
  exportDocumentMarkdown(artifactId: string): Promise<ArtifactMarkdownExport>
  exportDocumentDocx(
    artifactId: string,
    visualSnapshots?: Record<string, DocumentVisualSnapshot>,
  ): Promise<ArtifactDocxExport>
  patchSlideText(
    artifactId: string,
    baseVersion: number,
    slideId: string,
    textPath: string,
    newText: string,
    expectedText?: string,
  ): Promise<ArtifactTextPatchResult>
  patchSlideNotes(
    artifactId: string,
    baseVersion: number,
    slideId: string,
    notes: string,
  ): Promise<ArtifactTextPatchResult>
  listComments(artifactId: string, status?: ArtifactCommentStatus | 'all'): Promise<ArtifactCommentThread[]>
  createComment(artifactId: string, input: CreateArtifactCommentInput): Promise<ArtifactCommentThread>
  updateCommentDraft(artifactId: string, commentId: string, body: string): Promise<ArtifactCommentThread>
  submitComments(artifactId: string, commentIds?: string[]): Promise<ArtifactCommentThread[]>
  replyComment(artifactId: string, commentId: string, body: string, reopen?: boolean): Promise<ArtifactCommentThread>
  setCommentStatus(artifactId: string, commentId: string, status: 'open' | 'resolved'): Promise<ArtifactCommentThread>
  deleteComment(artifactId: string, commentId: string): Promise<boolean>
  /** 从事件中缓存的最新标题，供侧栏标签页 title() 同步读取。 */
  cachedTitle(artifactId: string): string | undefined
  rememberTitle(artifactId: string, title: string): void
  dispose(): void
}

/**
 * 界面一半的 `ftaiArtifacts` remote 桥接层：
 * 持有按插件代际隔离的连接状态、事件流订阅与轻量标题缓存，停用或热替换时自动断开并清理。
 */
export function createArtifactsBridge(ctx: Context, logger: AppLogger): ArtifactsClientBridge {
  let remoteApi: ArtifactsRemoteApi | null = null
  let disposed = false
  let stopWatching: (() => void) | undefined
  let ready = false
  const connectionListeners = new Set<() => void>()
  const eventListeners = new Set<(event: ArtifactEvent) => void>()
  const titles = new Map<string, string>()

  const setReady = (next: boolean) => {
    if (ready === next) return
    ready = next
    for (const listener of connectionListeners) {
      try {
        listener()
      } catch (error) {
        logger.warn('artifact connection listener failed', { error })
      }
    }
  }

  const dispatchEvent = (event: ArtifactEvent) => {
    if (event.kind === 'artifact/created' || event.kind === 'artifact/updated' || event.kind === 'artifact/renamed') {
      titles.set(event.artifact.id, event.artifact.title)
    } else if (event.kind === 'artifact/deleted') {
      titles.delete(event.artifactId)
    }
    for (const listener of eventListeners) {
      try {
        listener(event)
      } catch (error) {
        logger.warn('artifact event listener failed', { error })
      }
    }
  }

  ctx.inject(['remote.ftaiArtifacts'], (scope) => {
    const api = scope.remote.ftaiArtifacts
    scope.effect(() => {
      if (disposed) return () => {}
      stopWatching?.()
      remoteApi = api
      let stopped = false
      let stream: ReconnectingStream<ArtifactWatchFrame> | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      let delay = 500

      // 宿主连接恢复后，同一份方法表不会重新触发 inject。由 $stream 重订，
      // 每次等宿主的 ready 再通知面板、批注和卡片补读，不能只等下一次写入。
      const follow = async () => {
        stream = scope.remote.$stream<ArtifactWatchFrame>({
          name: 'ftai-artifacts: watchEvents',
          async *open(signal) {
            try {
              yield* api.watchEvents(signal)
            } finally {
              if (!stopped) setReady(false)
            }
          },
          ended: () => new Error('artifact event stream ended'),
        })
        for await (const frame of stream) {
          if (stopped) return
          if (frame.value.kind === 'ready') {
            frame.accept()
            delay = 500
            setReady(true)
          } else {
            dispatchEvent(frame.value)
          }
        }
      }

      // $stream 只处理 disconnected。插件进程更换时也可能返回 unavailable 或结束流，
      // 而命名空间尚未撤销；此时只在当前作用域内退避重试。
      const start = () => {
        void follow().catch((error: unknown) => {
          if (stopped) return
          logger.warn('artifact event stream interrupted, reopening', { error })
          retry = setTimeout(start, delay)
          delay = Math.min(delay * 2, 10_000)
        })
      }
      const stop = () => {
        if (stopped) return
        stopped = true
        clearTimeout(retry)
        void stream?.dispose()
        stopWatching = undefined
        remoteApi = null
        setReady(false)
      }
      stopWatching = stop
      start()
      return stop
    }, 'artifacts: client-remote')
  })

  const requireApi = (): ArtifactsRemoteApi => {
    if (!remoteApi) throw new Error('ftaiArtifacts remote service is unavailable')
    return remoteApi
  }

  const unwrap = <T,>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }): T => {
    if (result.ok) return result.value
    const err = new Error(result.error.message) as Error & { code: string }
    err.code = result.error.code
    throw err
  }

  return {
    isConnected: () => ready,
    subscribeConnection(listener) {
      connectionListeners.add(listener)
      return () => {
        connectionListeners.delete(listener)
      }
    },
    subscribeEvents(listener) {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    async getMeta(artifactId) {
      const meta = unwrap(await requireApi().getMeta(artifactId))
      titles.set(meta.id, meta.title)
      return meta
    },
    async listBySession(sessionId) {
      const list = unwrap(await requireApi().listBySession(sessionId))
      for (const item of list) titles.set(item.id, item.title)
      return list
    },
    async renameArtifact(artifactId, title) {
      const meta = unwrap(await requireApi().renameArtifact(artifactId, title))
      titles.set(meta.id, meta.title)
      return meta
    },
    async readSlidesSnapshot(artifactId) {
      const snap = unwrap(await requireApi().readSlidesSnapshot(artifactId))
      titles.set(snap.meta.id, snap.meta.title)
      return snap
    },
    async exportStandaloneHtml(artifactId) {
      return unwrap(await requireApi().exportStandaloneHtml(artifactId))
    },
    async readDocumentSnapshot(artifactId) {
      const snap = unwrap(await requireApi().readDocumentSnapshot(artifactId))
      titles.set(snap.meta.id, snap.meta.title)
      return snap
    },
    async patchDocumentBlock(artifactId, baseVersion, sectionId, startLine, endLine, newMarkdown, expectedSlice) {
      return unwrap(
        await requireApi().patchDocumentBlock(
          artifactId,
          baseVersion,
          sectionId,
          startLine,
          endLine,
          newMarkdown,
          expectedSlice,
        ),
      )
    },
    async writeDocumentSection(artifactId, baseVersion, sectionId, markdown) {
      return unwrap(await requireApi().writeDocumentSection(artifactId, baseVersion, sectionId, markdown))
    },
    async exportDocumentMarkdown(artifactId) {
      return unwrap(await requireApi().exportDocumentMarkdown(artifactId))
    },
    async exportDocumentDocx(artifactId, visualSnapshots) {
      return unwrap(await requireApi().exportDocumentDocx(artifactId, visualSnapshots))
    },
    async patchSlideText(artifactId, baseVersion, slideId, textPath, newText, expectedText) {
      return unwrap(await requireApi().patchSlideText(artifactId, baseVersion, slideId, textPath, newText, expectedText))
    },
    async patchSlideNotes(artifactId, baseVersion, slideId, notes) {
      return unwrap(await requireApi().patchSlideNotes(artifactId, baseVersion, slideId, notes))
    },
    async listComments(artifactId, status) {
      return unwrap(await requireApi().listComments(artifactId, status))
    },
    async createComment(artifactId, input) {
      return unwrap(await requireApi().createComment(artifactId, input))
    },
    async updateCommentDraft(artifactId, commentId, body) {
      return unwrap(await requireApi().updateCommentDraft(artifactId, commentId, body))
    },
    async submitComments(artifactId, commentIds) {
      return unwrap(await requireApi().submitComments(artifactId, commentIds))
    },
    async replyComment(artifactId, commentId, body, reopen) {
      return unwrap(await requireApi().replyComment(artifactId, commentId, body, reopen))
    },
    async setCommentStatus(artifactId, commentId, status) {
      return unwrap(await requireApi().setCommentStatus(artifactId, commentId, status))
    },
    async deleteComment(artifactId, commentId) {
      return unwrap(await requireApi().deleteComment(artifactId, commentId))
    },
    cachedTitle(artifactId) {
      return titles.get(artifactId)
    },
    rememberTitle(artifactId, title) {
      if (title.trim()) titles.set(artifactId, title.trim())
    },
    dispose() {
      disposed = true
      connectionListeners.clear()
      eventListeners.clear()
      stopWatching?.()
    },
  }
}

/** 桥层抛出的错误带稳定错误码；调用方用它判断具体失败原因，不自行强转。 */
export function hasErrorCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && (cause as Error & { code?: string }).code === code
}
