import type { FeedbackImageType, FeedbackSessionPreview, FeedbackSubmitRequest } from '../../types.ts'
import { FEEDBACK_IMAGE_MAX_BYTES, FEEDBACK_IMAGE_TYPES, FEEDBACK_MAX_IMAGES } from '../limits.ts'
import { feedbackErrorKey } from '../errors.ts'

export class FeedbackRemoteError extends Error {
  constructor(readonly code: string, readonly details?: unknown) { super(code) }
}
export interface PendingImage { key: number; file: File; type: FeedbackImageType; previewUrl: string }
export interface FeedbackIdentity { key: string; email: string }
export interface FeedbackPort {
  previewSession(sessionId: string, signal: AbortSignal): Promise<FeedbackSessionPreview>
  uploadImage(file: File, type: FeedbackImageType, signal: AbortSignal): Promise<string>
  submit(request: FeedbackSubmitRequest): Promise<number>
  flushLogs(): Promise<void>
  /** 埋点：打开反馈弹窗。 */
  opened(): void
  /** 埋点：宿主收下这条反馈；只报勾选与数量，不报正文和联系方式。 */
  submitted(summary: { includeSession: boolean; imageCount: number; contactEmail: boolean }): void
}
/** 正文上限与服务端一致（按字符数）；输入框的 maxLength 同样是它。 */
export const FEEDBACK_DETAILS_MAX = 4000
/**
 * 错误按出处就近显示，值是文案键，空串表示没有：`imageError` 在截图区下方，`emailError` 在邮箱下方，
 * `submitError` 在底部按钮上方。预览只是查看，`previewStatus` 为 failed 时预览页给出重试。
 */
const empty = () => ({
  open: false, view: 'form' as 'form' | 'preview',
  content: '', images: [] as PendingImage[], includeSession: false, emailEnabled: false, email: '',
  preview: null as FeedbackSessionPreview | null, previewStatus: 'idle' as 'idle' | 'loading' | 'ready' | 'failed',
  imageError: '', emailError: '', submitError: '',
  submitting: false, submitted: false,
})
/** 表单与上传归本代插件；关闭、换主体和撤销均作废后续步骤，不重发已经交给宿主的请求。 */
export function createFeedback(port: FeedbackPort, invalidate: () => void, warn: (message: string, error: unknown) => void) {
  let state = empty(), identity: FeedbackIdentity | null = null, hostSessionId: string | null = null
  const listeners = new Set<() => void>()
  let disposed = false, nextImage = 0, operation = new AbortController(), previewLoad: AbortController | undefined
  let returnFocus: HTMLElement | null = null
  const patch = (next: Partial<typeof state>) => { if (!disposed) { state = { ...state, ...next }; for (const listener of listeners) listener() } }
  const clearImages = () => { for (const image of state.images) URL.revokeObjectURL(image.previewUrl) }
  function reset() {
    operation.abort(); operation = new AbortController(); previewLoad?.abort(); previewLoad = undefined
    clearImages(); patch(empty())
  }
  /**
   * 读当前会话的预览：打开弹窗时读一次，给勾选行显示标题；每次进入预览页再读一次，看到的就是此刻会发送的内容。
   * 重读期间保留上一次的结果；换会话、关闭或撤销时作废，迟到的结果不写回。
   */
  async function loadPreview() {
    previewLoad?.abort(); previewLoad = undefined
    const sessionId = hostSessionId
    if (!state.open || disposed || sessionId === null) return
    const controller = new AbortController(); previewLoad = controller
    patch({ previewStatus: 'loading' })
    try {
      const preview = await port.previewSession(sessionId, controller.signal)
      if (!controller.signal.aborted && !disposed) patch({ preview, previewStatus: 'ready' })
    } catch (error) {
      if (controller.signal.aborted || disposed) return
      warn('failed to preview the session', error)
      patch({ previewStatus: 'failed' })
    } finally { if (previewLoad === controller) previewLoad = undefined }
  }
  function setOpen(open: boolean) {
    if (disposed || state.submitting || (open && !identity)) return
    if (!open) { reset(); return }
    if (state.open) return
    reset()
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const menuId = active?.closest('[role="menu"]')?.id
    // 菜单项会随选择卸载，返回其公开 aria-controls 触发器；普通命令保留原焦点。
    returnFocus = menuId ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menuId)}"]`) ?? active : active
    patch({ open: true, email: identity?.email ?? '' }); port.opened(); void loadPreview()
  }
  function addImages(files: File[]) {
    if (!state.open || state.submitting || state.submitted || disposed) return
    // 一次添加里出的最后一个问题；全部收下时清掉上一次的提示
    let imageError = ''
    for (const file of files) {
      if (state.images.length >= FEEDBACK_MAX_IMAGES) { imageError = 'errors.imageTooMany'; break }
      const type = FEEDBACK_IMAGE_TYPES.find(type => type === file.type)
      if (!type) { imageError = 'errors.imageTypeInvalid'; continue }
      if (file.size > FEEDBACK_IMAGE_MAX_BYTES) { imageError = 'errors.imageTooLarge'; continue }
      patch({ images: [...state.images, { key: nextImage++, file, type, previewUrl: URL.createObjectURL(file) }] })
    }
    patch({ imageError })
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    available: () => !disposed && identity !== null,
    setIdentity(next: FeedbackIdentity | null) {
      if (disposed) return
      if (next?.key !== identity?.key) { reset(); identity = next; invalidate() }
      else identity = next
    },
    setSession(id: string | null) {
      if (id === hostSessionId) return
      // 换了会话：勾选与预览都属于旧会话，作废后按新会话重读
      hostSessionId = id; previewLoad?.abort(); previewLoad = undefined
      patch({ includeSession: false, preview: null, previewStatus: 'idle', view: 'form' })
      void loadPreview()
    },
    setOpen,
    restoreFocus(event: Event) { if (returnFocus?.isConnected) { event.preventDefault(); returnFocus.focus() } },
    /** 在表单与预览页之间切换；进入预览页时重读会话。提交中与提交后不切换。 */
    setView(view: 'form' | 'preview') {
      if (!state.open || state.submitting || state.submitted || disposed || (view === 'preview' && hostSessionId === null)) return
      patch({ view })
      if (view === 'preview') void loadPreview()
    },
    edit(next: Partial<Pick<typeof state, 'content' | 'includeSession' | 'emailEnabled' | 'email'>>) {
      if (!state.open || state.submitting || state.submitted || disposed) return
      patch({ ...next, ...('email' in next || 'emailEnabled' in next ? { emailError: '' } : {}) })
    },
    addImages,
    removeImage(key: number) {
      if (state.submitting || disposed) return
      const image = state.images.find(image => image.key === key)
      if (!image) return
      URL.revokeObjectURL(image.previewUrl); patch({ images: state.images.filter(candidate => candidate !== image), imageError: '' })
    },
    async submit() {
      if (!state.open || !identity || state.submitting || state.submitted || disposed) return
      const details = state.content.trim(), email = state.emailEnabled ? state.email.trim() : ''
      // 正文为空时提交按钮不可点，这里只防直接调用
      if (!details) return
      if (details.length > FEEDBACK_DETAILS_MAX) { patch({ submitError: 'errors.contentTooLong' }); return }
      if (state.emailEnabled && !email) { patch({ emailError: 'errors.contactEmailInvalid' }); return }
      // 在首个 await 前冻结正文、附件和会话，切页/换账号不能改变提交载荷。
      const signal = operation.signal, images = state.images.slice()
      const request = { details, includeSession: state.includeSession && hostSessionId !== null, sessionId: hostSessionId, contact: { email: email || null } }
      patch({ submitting: true, submitError: '', emailError: '' })
      try {
        await port.flushLogs()
        if (signal.aborted || disposed) return
        const imageIds = await Promise.all(images.map(image => port.uploadImage(image.file, image.type, signal)))
        if (signal.aborted || disposed) return
        await port.submit({ ...request, imageIds })
        if (signal.aborted || disposed) return
        port.submitted({ includeSession: request.includeSession, imageCount: images.length, contactEmail: request.contact.email !== null }); patch({ submitted: true })
      } catch (error) {
        if (signal.aborted || disposed) return
        warn('failed to submit feedback', error)
        const key = error instanceof FeedbackRemoteError ? feedbackErrorKey(error.code, error.details) : 'errors.submitFailed'
        // 服务端判定邮箱无效时提示落在邮箱下方，其余落在按钮上方
        patch(key === 'errors.contactEmailInvalid' ? { emailError: key } : { submitError: key })
      } finally { if (!signal.aborted && !disposed) patch({ submitting: false }) }
    },
    connected() { void loadPreview() },
    disconnected() { reset() },
    dispose() { if (disposed) return; reset(); disposed = true; identity = null; listeners.clear(); returnFocus = null },
  }
}
export type Feedback = ReturnType<typeof createFeedback>
