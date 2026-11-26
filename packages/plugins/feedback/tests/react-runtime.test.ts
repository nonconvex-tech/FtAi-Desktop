import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createFeedback, FeedbackRemoteError, type FeedbackPort } from '../src/client/react/runtime.ts'
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
const identity = { key: 'user/company1', email: 'test@example.test' }
let cleanups: (() => void)[] = []
beforeEach(() => { vi.stubGlobal('document', { activeElement: null }); vi.stubGlobal('HTMLElement', class {}); vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:proof'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {}) })
afterEach(() => { for (const cleanup of cleanups) cleanup(); cleanups = []; vi.restoreAllMocks(); vi.unstubAllGlobals() })
function setup(overrides: Partial<FeedbackPort> = {}) {
  const port = { previewSession: vi.fn(async (_sessionId: string, _signal: AbortSignal) => sessionPreview), uploadImage: vi.fn(async () => 'image-proof'), submit: vi.fn(async () => 1), flushLogs: vi.fn(async () => {}), opened: vi.fn(), submitted: vi.fn(), ...overrides }
  const invalidate = vi.fn(), runtime = createFeedback(port, invalidate, vi.fn()); cleanups.push(runtime.dispose)
  runtime.setIdentity(identity); runtime.setOpen(true); runtime.edit({ content: 'proof' })
  return { runtime, port, invalidate }
}
const image = () => new File(['png'], 'proof.png', { type: 'image/png' })
const sessionPreview = { title: 'proof title', bytes: 10, items: [] }
it('未登录不能打开，主体改变关闭并清空表单与附件', async () => {
  const { runtime, invalidate } = setup(); runtime.addImages([image()]); await Promise.resolve()
  runtime.setIdentity({ ...identity, key: 'user/company2' }); expect(runtime.getSnapshot()).toMatchObject({ open: false, content: '', images: [] }); expect(URL.revokeObjectURL).toHaveBeenCalledOnce()
  runtime.setIdentity(null); runtime.setOpen(true); expect(runtime.getSnapshot().open).toBe(false); expect(runtime.available()).toBe(false); expect(invalidate).toHaveBeenCalledTimes(3)
})
it('关闭重开是新草稿', () => {
  const { runtime } = setup()
  runtime.setOpen(false); runtime.setOpen(true)
  expect(runtime.getSnapshot()).toMatchObject({ open: true, content: '' })
})
it('图片限制格式、5MiB、10张，提示落在截图区，收下或移除后清掉；移除/关闭时释放预览', () => {
  const { runtime } = setup(); runtime.addImages([new File(['x'], 'x.txt', { type: 'text/plain' })]); expect(runtime.getSnapshot().imageError).toBe('errors.imageTypeInvalid')
  runtime.addImages([image()]); expect(runtime.getSnapshot().imageError).toBe('')
  runtime.addImages([new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' })]); expect(runtime.getSnapshot().imageError).toBe('errors.imageTooLarge')
  runtime.addImages(Array.from({ length: 10 }, image)); expect(runtime.getSnapshot().images).toHaveLength(10); expect(runtime.getSnapshot().imageError).toBe('errors.imageTooMany')
  runtime.removeImage(runtime.getSnapshot().images[0]!.key); expect(runtime.getSnapshot().imageError).toBe(''); runtime.setOpen(false); expect(URL.revokeObjectURL).toHaveBeenCalledTimes(10)
})
it('空正文不提交也不提示，超长提示在按钮旁，邮箱为空提示在邮箱下、改邮箱后清掉，都不调用宿主', async () => {
  const { runtime, port } = setup(); runtime.edit({ content: ' ' }); await runtime.submit(); expect(runtime.getSnapshot()).toMatchObject({ submitError: '', emailError: '', submitting: false })
  runtime.edit({ content: 'x'.repeat(4001) }); await runtime.submit(); expect(runtime.getSnapshot().submitError).toBe('errors.contentTooLong')
  runtime.edit({ content: 'proof', emailEnabled: true, email: ' ' }); await runtime.submit(); expect(runtime.getSnapshot().emailError).toBe('errors.contactEmailInvalid')
  runtime.edit({ email: 'me@example.test' }); expect(runtime.getSnapshot().emailError).toBe(''); expect(port.flushLogs).not.toHaveBeenCalled(); expect(port.submit).not.toHaveBeenCalled()
})
it('提交冻结会话和正文，提交中防重复、禁止关闭，成功只记一次', async () => {
  const gate = deferred<void>(), { runtime, port } = setup({ flushLogs: () => gate.promise }); runtime.setSession('original'); runtime.edit({ includeSession: true }); runtime.addImages([image()])
  const run = runtime.submit(); runtime.setSession('other'); runtime.edit({ content: 'ignored' }); runtime.setOpen(false); await runtime.submit(); expect(runtime.getSnapshot().open).toBe(true)
  gate.resolve(); await run; expect(port.submit).toHaveBeenCalledWith(expect.objectContaining({ details: 'proof', sessionId: 'original', includeSession: true, imageIds: ['image-proof'] })); expect(port.submitted).toHaveBeenCalledOnce(); expect(port.submitted).toHaveBeenCalledWith({ includeSession: true, imageCount: 1, contactEmail: false }); expect(port.opened).toHaveBeenCalledOnce(); expect(runtime.getSnapshot().submitted).toBe(true)
})
it('flushLogs等待时切换主体不再上传或提交', async () => {
  const gate = deferred<void>(), { runtime, port } = setup({ flushLogs: () => gate.promise }); runtime.addImages([image()]); const run = runtime.submit(); runtime.setIdentity({ ...identity, key: 'B' }); gate.resolve(); await run
  expect(port.uploadImage).not.toHaveBeenCalled(); expect(port.submit).not.toHaveBeenCalled(); expect(runtime.getSnapshot().open).toBe(false)
})
it('上传中卸载不提交，迟到上传不能重开表单', async () => {
  const gate = deferred<string>(), { runtime, port } = setup({ uploadImage: () => gate.promise }); runtime.addImages([image()]); const run = runtime.submit(); await Promise.resolve(); runtime.dispose(); gate.resolve('late'); await run
  expect(port.submit).not.toHaveBeenCalled(); expect(port.submitted).not.toHaveBeenCalled(); expect(runtime.getSnapshot().open).toBe(false)
})
it('提交已发出时换主体不展示旧成功、不埋点、不重试', async () => {
  const gate = deferred<number>(), submit = vi.fn(() => gate.promise), { runtime, port } = setup({ submit }); const run = runtime.submit(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  expect(submit).toHaveBeenCalledOnce(); runtime.setIdentity({ ...identity, key: 'B' }); runtime.setOpen(true); gate.resolve(2); await run
  expect(runtime.getSnapshot()).toMatchObject({ open: true, submitted: false, submitting: false }); expect(port.submitted).not.toHaveBeenCalled(); expect(submit).toHaveBeenCalledOnce()
})
it('宿主错误按码翻译，保留草稿并允许用户显式重试', async () => {
  const submit = vi.fn().mockRejectedValueOnce(new FeedbackRemoteError('ftai-feedback/rejected', { code: 'FEEDBACK_ATTACHMENT_QUOTA_EXCEEDED' })).mockResolvedValue(2)
  const { runtime } = setup({ submit }); await runtime.submit(); expect(runtime.getSnapshot()).toMatchObject({ submitError: 'errors.attachmentQuotaExceeded', content: 'proof', submitting: false }); await runtime.submit(); expect(submit).toHaveBeenCalledTimes(2); expect(runtime.getSnapshot()).toMatchObject({ submitted: true, submitError: '' })
})
it('服务端判定邮箱无效时提示落在邮箱下，不在按钮旁', async () => {
  const submit = vi.fn().mockRejectedValue(new FeedbackRemoteError('ftai-feedback/rejected', { code: 'FEEDBACK_CONTACT_EMAIL_INVALID' }))
  const { runtime } = setup({ submit }); runtime.edit({ emailEnabled: true, email: 'bad' }); await runtime.submit(); expect(runtime.getSnapshot()).toMatchObject({ emailError: 'errors.contactEmailInvalid', submitError: '' })
})
it('有会话时打开即读预览，进入预览页重读；没有会话时不读、不进预览页', async () => {
  const { runtime, port } = setup(); runtime.setView('preview'); expect(runtime.getSnapshot().view).toBe('form'); expect(port.previewSession).not.toHaveBeenCalled()
  runtime.setSession('A'); await flush(); expect(port.previewSession).toHaveBeenLastCalledWith('A', expect.any(AbortSignal)); expect(runtime.getSnapshot()).toMatchObject({ preview: sessionPreview, previewStatus: 'ready' })
  runtime.setView('preview'); expect(runtime.getSnapshot()).toMatchObject({ view: 'preview', previewStatus: 'loading', preview: sessionPreview }); await flush(); expect(port.previewSession).toHaveBeenCalledTimes(2)
  runtime.setOpen(false); runtime.setOpen(true); expect(port.previewSession).toHaveBeenCalledTimes(3); expect(runtime.getSnapshot().view).toBe('form')
})
it('换会话作废旧预览：迟到的结果不写回，回到表单并按新会话重读；读失败标为失败可重试', async () => {
  const late = deferred<typeof sessionPreview>()
  let failB = true
  const previewSession = vi.fn(async (sessionId: string, _signal: AbortSignal) => {
    if (sessionId === 'A') return late.promise
    if (failB) { failB = false; throw new FeedbackRemoteError('ftai-feedback/session-not-found') }
    return sessionPreview
  })
  const { runtime } = setup({ previewSession }); runtime.setSession('A'); runtime.setView('preview'); expect(runtime.getSnapshot().view).toBe('preview')
  const signals = previewSession.mock.calls.map(call => call[1])
  runtime.setSession('B'); expect(runtime.getSnapshot()).toMatchObject({ view: 'form', preview: null }); expect(signals.every(signal => signal.aborted)).toBe(true)
  late.resolve({ ...sessionPreview, title: 'stale' }); await flush(); expect(runtime.getSnapshot()).toMatchObject({ preview: null, previewStatus: 'failed' }); expect(previewSession).toHaveBeenLastCalledWith('B', expect.any(AbortSignal))
  runtime.setView('preview'); await flush(); expect(runtime.getSnapshot()).toMatchObject({ view: 'preview', preview: sessionPreview, previewStatus: 'ready' })
})
it('提交中与提交后不切换到预览页', async () => {
  const gate = deferred<void>(), { runtime } = setup({ flushLogs: () => gate.promise }); runtime.setSession('A'); const run = runtime.submit()
  runtime.setView('preview'); expect(runtime.getSnapshot().view).toBe('form'); gate.resolve(); await run
  runtime.setView('preview'); expect(runtime.getSnapshot()).toMatchObject({ submitted: true, view: 'form' })
})
it('清除/更换会话撤掉日志勾选，断开remote关闭并作废请求', () => {
  const { runtime } = setup(); runtime.setSession('A'); runtime.edit({ includeSession: true }); runtime.setSession(null); expect(runtime.getSnapshot().includeSession).toBe(false); runtime.disconnected(); expect(runtime.getSnapshot().open).toBe(false)
})
