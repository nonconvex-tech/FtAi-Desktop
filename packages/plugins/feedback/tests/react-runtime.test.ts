import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createFeedback, FeedbackRemoteError, type FeedbackPort } from '../src/client/react/runtime.ts'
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
it('关闭重开是新草稿', () => {
  const { runtime } = setup()
  runtime.setOpen(false); runtime.setOpen(true)
  expect(runtime.getSnapshot()).toMatchObject({ open: true, content: '' })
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
it('宿主错误按码翻译，保留草稿并允许用户显式重试', async () => {
  const submit = vi.fn().mockRejectedValueOnce(new FeedbackRemoteError('ftai-feedback/rejected', { code: 'FEEDBACK_ATTACHMENT_QUOTA_EXCEEDED' })).mockResolvedValue(2)
  const { runtime } = setup({ submit }); await runtime.submit(); expect(runtime.getSnapshot()).toMatchObject({ submitError: 'errors.attachmentQuotaExceeded', content: 'proof', submitting: false }); await runtime.submit(); expect(submit).toHaveBeenCalledTimes(2); expect(runtime.getSnapshot()).toMatchObject({ submitted: true, submitError: '' })
})
it('服务端判定邮箱无效时提示落在邮箱下，不在按钮旁', async () => {
  const submit = vi.fn().mockRejectedValue(new FeedbackRemoteError('ftai-feedback/rejected', { code: 'FEEDBACK_CONTACT_EMAIL_INVALID' }))
  const { runtime } = setup({ submit }); runtime.edit({ emailEnabled: true, email: 'bad' }); await runtime.submit(); expect(runtime.getSnapshot()).toMatchObject({ emailError: 'errors.contactEmailInvalid', submitError: '' })
})
it('提交中与提交后不切换到预览页', async () => {
  const gate = deferred<void>(), { runtime } = setup({ flushLogs: () => gate.promise }); runtime.setSession('A'); const run = runtime.submit()
  runtime.setView('preview'); expect(runtime.getSnapshot().view).toBe('form'); gate.resolve(); await run
  runtime.setView('preview'); expect(runtime.getSnapshot()).toMatchObject({ submitted: true, view: 'form' })
})
it('清除/更换会话撤掉日志勾选，断开remote关闭并作废请求', () => {
  const { runtime } = setup(); runtime.setSession('A'); runtime.edit({ includeSession: true }); runtime.setSession(null); expect(runtime.getSnapshot().includeSession).toBe(false); runtime.disconnected(); expect(runtime.getSnapshot().open).toBe(false)
})
