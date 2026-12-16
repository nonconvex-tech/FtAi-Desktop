import { expect, it, vi } from 'vitest'
import { createContent } from '@/stores/react/content'
import { resolveExternalResourceTarget } from '@/services/external-link.service'
import type { FileViewSnapshot } from '@/services/file-viewer.service'
import { applicationFixture, deferred } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const image: FileViewSnapshot = { exists: true, isFile: true, isDirectory: false, tooLarge: false, base64: 'cHJvb2Y=', mimeType: 'image/png', text: null, sizeBytes: 5 }
function fixture() { const services = applicationFixture().services.content, notices = { notice: vi.fn(), t: (key: string) => key }; return { services, notices, content: createContent(services, notices) } }

it('外链解析只出确认，A 的迟到结果及关闭后结果不能覆盖 B；确认不可重复提交', async () => {
  const { services: s, content: c } = fixture(), a = deferred<{ kind: 'url'; value: string }>(), b = deferred<{ kind: 'url'; value: string }>(), opened = deferred<void>()
  s.links.resolve.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
  const first = c.requestLink('https://a.test'), second = c.requestLink('https://b.test')
  b.resolve({ kind: 'url', value: 'https://b.test/' }); await second
  a.resolve({ kind: 'url', value: 'https://a.test/' }); await first
  expect(c.store.getState().target?.value).toBe('https://b.test/')
  expect(s.links.open).not.toHaveBeenCalled()
  s.links.open.mockReturnValue(opened.promise)
  const confirm = c.confirmLink(); await c.confirmLink(); expect(s.links.open).toHaveBeenCalledTimes(1)
  c.close(); opened.resolve(); await confirm; expect(c.store.getState().target).toBeNull()
  c.dispose()
})
it('文件预览与轮次差异只读，关闭后迟到结果不复活；共享路径不自动读取', async () => {
  const { services: s, content: c } = fixture(), a = deferred<FileViewSnapshot>()
  s.files.read.mockReturnValueOnce(a.promise)
  const first = c.previewFile('/tmp/a.md'); c.close(); a.resolve({ ...image, base64: null, mimeType: 'text/markdown', text: '# A' }); await first
  expect(c.store.getState().preview).toBeNull()
  await c.previewFile('\\\\host\\secret.txt'); expect(s.files.read).toHaveBeenCalledTimes(1)
  const summary = { sessionId: 'a', turnId: 'a:1', seq: 3, recordedAt: 1, cwd: '/tmp', files: [], total: 0 }
  await c.previewDiff(summary, 2); expect(s.changes.contents).toHaveBeenCalledWith(summary, 2)
  expect(c.store.getState().preview).toMatchObject({ kind: 'diff', index: 2 })
  expect(s.links.open).not.toHaveBeenCalled(); expect(s.report.exportMarkdown).not.toHaveBeenCalled()
  c.dispose()
})
it('产物按净变化派生，文档只 stat、网站才读标题，StrictMode 同步重挂共享读取', async () => {
  const { services: s, content: c } = fixture()
  s.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 5 })
  s.files.read.mockResolvedValue({ ...image, base64: null, text: '<title>Proof &amp; Report</title>' })
  const summary = { sessionId: 'a', turnId: 'a:1', seq: 3, recordedAt: 1, cwd: '/tmp', files: [
    { path: 'proof.html', kind: 'add' as const, added: 1, removed: 0 }, { path: 'old.pdf', kind: 'update' as const, added: 1, removed: 0 }, { path: 'new.pdf', kind: 'add' as const, added: 1, removed: 0 },
  ], total: 3 }
  const a = c.artifacts(summary, []), b = c.artifacts(summary, [])
  expect(a).toBe(b)
  expect((await a).map(value => [value.path, value.title])).toEqual([['/tmp/proof.html', 'Proof & Report'], ['/tmp/new.pdf', 'new.pdf']])
  expect(s.files.stat).toHaveBeenCalledTimes(2); expect(s.files.read).toHaveBeenCalledTimes(1)
  s.files.stat.mockResolvedValue({ exists: false, isFile: false, isDirectory: false, sizeBytes: 0 })
  expect(await c.artifacts(summary, [])).toEqual([])
  c.dispose()
})
it('任务记录订阅懒建立一次，读取期间的变更会补读，销毁后不继续接收', async () => {
  const { services: s, content: c } = fixture(), first = deferred<never[]>()
  let changed!: () => void
  const stop = vi.fn()
  s.schedules.onChanged.mockImplementation(handler => { changed = handler; return stop }); s.schedules.catalog.mockReturnValueOnce(first.promise)
  expect(s.schedules.catalog).not.toHaveBeenCalled()
  const loading = c.ensureSchedules(); c.ensureSchedules(); changed()
  expect(s.schedules.catalog).toHaveBeenCalledTimes(1)
  first.resolve([]); await loading
  expect(s.schedules.catalog).toHaveBeenCalledTimes(2); expect(s.schedules.onChanged).toHaveBeenCalledTimes(1)
  c.dispose(); changed(); expect(stop).toHaveBeenCalledTimes(1); expect(s.schedules.catalog).toHaveBeenCalledTimes(2)
})
it('链接解析失败只弹顶部错误提示、不打开内容弹窗，复制故障不触发自动打开或导出', async () => {
  const { services: s, notices, content: c } = fixture()
  s.links.resolve.mockRejectedValue(Object.assign(new Error('bad'), { code: 'unsupportedProtocol' }))
  await c.requestLink('bad:target')
  expect(c.store.getState()).toMatchObject({ error: null, pending: null, target: null, preview: null })
  expect(notices.notice).toHaveBeenCalledWith('error', 'externalResource.errors.unsupportedProtocol')
  // 宿主给出未知码时按无效链接提示。
  s.links.resolve.mockRejectedValue(Object.assign(new Error('bad'), { code: 'somethingElse' }))
  await c.requestLink('bad:target'); expect(notices.notice).toHaveBeenLastCalledWith('error', 'externalResource.errors.invalidLink')
  c.dispose(); await c.copy('late'); await c.exportReport('late', 'late')
  expect(s.report.copyMarkdown).not.toHaveBeenCalled(); expect(s.report.exportMarkdown).not.toHaveBeenCalled(); expect(s.links.open).not.toHaveBeenCalled()
})

it('历史文件附件先取宿主只读副本再定位，保持 Finder 动作而不改成读取内容', async () => {
  const { services: s, content: c } = fixture()
  s.chat.fileAttachmentPath.mockResolvedValue('/tmp/host-proof.txt')
  expect(await c.revealAttachment({ id: 'f', kind: 'file', name: 'proof.txt', path: '', hostAttachment: { sessionId: 'a', attachmentId: 'host' }, createdAt: 1 })).toBe(true)
  expect(s.links.reveal).toHaveBeenCalledExactlyOnceWith('/tmp/host-proof.txt'); expect(s.files.read).not.toHaveBeenCalled(); c.dispose()
})
it('网站内置打开经公开解析服务，携带来源会话；并拒绝已撤销工作区的迟到URL',async()=>{
  const {services:s,content:c}=fixture(),wait=deferred<string>(),browser=vi.fn(()=>true),port={file:vi.fn(()=>true),review:vi.fn(()=>true),browser};s.web.resolve=vi.fn(()=>wait.promise);const detach=c.attachWorkspace(port);const artifact={kind:'website' as const,path:'/tmp/site/index.html',fallbackTitle:'site'},target={kind:'builtInPreview' as const,id:'builtin',label:'builtin'};const p=c.openArtifact(artifact,target,'a');detach();wait.resolve('ftai-preview://site/');await expect(p).rejects.toHaveProperty('code','openUnavailable');expect(browser).not.toHaveBeenCalled();c.attachWorkspace(port);await c.openArtifact(artifact,target,'a');expect(browser).toHaveBeenCalledWith('ftai-preview://site/','a');c.dispose()
})
it('会话消息里的网页链接在内置浏览器打开；没有来源会话或开不了时退回确认弹窗', async () => {
  const { services: s, content: c } = fixture(), browser = vi.fn(() => true), port = { file: vi.fn(() => true), review: vi.fn(() => true), browser }
  c.attachWorkspace(port); s.links.resolve.mockResolvedValue({ kind: 'url', value: 'https://git.test/mr/1' })
  await c.requestLink('https://git.test/mr/1', undefined, 'a')
  expect(browser).toHaveBeenCalledExactlyOnceWith('https://git.test/mr/1', 'a'); expect(c.store.getState().target).toBeNull()
  await c.requestLink('https://git.test/mr/1')
  expect(browser).toHaveBeenCalledOnce(); expect(c.store.getState().target).toEqual({ kind: 'url', value: 'https://git.test/mr/1' })
  c.close(); browser.mockReturnValue(false)
  await c.requestLink('https://git.test/mr/1', undefined, 'a')
  expect(c.store.getState().target).toEqual({ kind: 'url', value: 'https://git.test/mr/1' }); c.dispose()
})
it('会话网页交给指定浏览器，沿用地址解析规则，单次选择不改变下一次打开', async () => {
  const { services: s, content: c } = fixture()
  s.links.resolve.mockImplementation(resolveExternalResourceTarget)
  const browser = vi.fn(() => true)
  c.attachWorkspace({ browser, file: () => false, review: () => false })
  const href = 'https://EXAMPLE.test/a?q=1#p', url = 'https://example.test/a?q=1#p'
  await c.requestLink(href, undefined, 'a', undefined, 'system')
  expect(s.links.open).toHaveBeenCalledWith({ kind: 'url', value: url })
  expect(browser).not.toHaveBeenCalled()
  expect(c.store.getState()).toMatchObject({ pending: null, target: null })
  await c.requestLink(href, undefined, 'a', undefined, 'builtin')
  expect(browser).toHaveBeenCalledWith(url, 'a')
  c.dispose()
})
it('系统浏览器选项不放行文件、其他协议、失效来源或无会话的链接', async () => {
  const { services: s, content: c } = fixture()
  s.links.resolve.mockImplementation(resolveExternalResourceTarget)
  await c.requestLink('file:///tmp/note.md#L12', undefined, 'a', undefined, 'system')
  expect(c.store.getState().target).toEqual({ kind: 'path', value: '/tmp/note.md', line: 12 })
  await c.requestLink('custom:target', undefined, 'a', undefined, 'system')
  expect(c.store.getState().target).toBeNull()
  await c.requestLink('https://example.test', undefined, 'a', () => false, 'system')
  expect(c.store.getState().target).toBeNull()
  await c.requestLink('https://example.test', undefined, undefined, undefined, 'system')
  expect(c.store.getState().target).toEqual({ kind: 'url', value: 'https://example.test/' })
  expect(s.links.open).not.toHaveBeenCalled()
  c.dispose()
})
it('系统打开失败提示错误，不自动改用内置浏览器', async () => {
  const { services: s, content: c, notices } = fixture(), browser = vi.fn(() => true)
  c.attachWorkspace({ browser, file: () => false, review: () => false })
  s.links.open.mockRejectedValue(new Error('unavailable'))
  await c.requestLink('https://example.test', undefined, 'a', undefined, 'system')
  expect(notices.notice).toHaveBeenCalledWith('error', 'webOpen.errors.openFailed')
  expect(browser).not.toHaveBeenCalled()
  expect(c.store.getState()).toMatchObject({ pending: null, target: null })
  c.dispose()
})
it('文件链接在解析期间来源卸载后不再打开标签或确认弹窗',async()=>{
  const {services:s,content:c}=fixture(),wait=deferred<{kind:'path';value:string}>(),port={file:vi.fn(()=>true),review:vi.fn(()=>true),browser:vi.fn(()=>true)};c.attachWorkspace(port);s.links.resolve.mockReturnValue(wait.promise);let active=true;const pending=c.requestLink('/tmp/file',undefined,'a',()=>active);active=false;wait.resolve({kind:'path',value:'/tmp/file'});await pending;expect(port.file).not.toHaveBeenCalled();expect(c.store.getState().target).toBeNull();c.dispose()
})
