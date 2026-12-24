// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import { Composer } from '@/components/react/chat/Composer'
import { MessageEditCard } from '@/components/react/chat/MessageEdit'
import { usePathMentions } from '@/composables/react/usePathMentions'
import { renderFixture, settleRender } from './helpers/react-render'
import { deferred, hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.useRealTimers(); vi.unstubAllGlobals() })

const hit = (path: string) => ({ path, fullPath: '/repo/' + path, isDir: false, score: 1, indices: [], fileName: path })
async function lookup() {
  const f = await renderFixture(); cleanup.push(f.dispose)
  await f.app.composer.ensureConnected()
  let state!: ReturnType<typeof usePathMentions>
  function Probe({ cwd, query }: { cwd: string; query: string }) { state = usePathMentions(cwd, query); return null }
  vi.useFakeTimers()
  return { ...f, get state() { return state }, show: (query: string, cwd = '/repo') => f.render(h(Probe, { cwd, query })), tick: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
}

it('空查询只列根目录：目录优先、排除 .git、最多八项', async () => {
  const f = await lookup()
  f.services.composer.files.listDir.mockResolvedValue([{ name: 'z', path: '/repo/z', isDir: false }, { name: '.git', path: '/repo/.git', isDir: true }, ...Array.from({ length: 10 }, (_, i) => ({ name: 'dir' + i, path: '/repo/dir' + i, isDir: true }))])
  await f.show(''); await f.tick(1)
  expect(f.services.composer.files.search).not.toHaveBeenCalled()
  expect(f.state.paths).toHaveLength(8)
  expect(f.state.paths.every((path) => path.fullPath.includes('/dir'))).toBe(true)
})

it('末尾斜杠读该层，保留大小写与带空格文件名', async () => {
  const f = await lookup()
  f.services.composer.files.listDir.mockResolvedValue([{ name: '中文 文档.md', path: '/repo/Src/中文 文档.md', isDir: false }])
  await f.show('Src/'); await f.tick(1)
  expect(f.services.composer.files.listDir).toHaveBeenCalledWith('/repo', 'Src')
  expect(f.state.paths.map((path) => path.fullPath)).toEqual(['/repo/Src/中文 文档.md'])
})

it.each(['换查询词', '换目录', '收起菜单'])('%s后取消本次搜索，迟到结果不写回', async (kind) => {
  const f = await lookup(), old = deferred<ReturnType<typeof hit>[]>()
  f.services.composer.files.search.mockReturnValueOnce(old.promise)
  await f.show('file'); await f.tick(150)
  await (kind === '收起菜单' ? f.render(null) : f.show(kind === '换查询词' ? 'files' : 'file', kind === '换目录' ? '/worktree' : '/repo'))
  await act(async () => old.resolve([hit('old.ts')]))
  expect(f.services.composer.files.cancelSearch).toHaveBeenCalledTimes(1)
  expect(f.state.paths).toEqual([])
})

it('读取失败与空结果可区分，重新打开可重试', async () => {
  const f = await lookup()
  f.services.composer.files.listDir.mockRejectedValueOnce(new Error('gone')).mockResolvedValueOnce([])
  await f.show(''); await f.tick(1)
  expect(f.state.status).toBe('failed')
  await f.render(null); await f.show(''); await f.tick(1)
  expect(f.state).toEqual({ paths: [], status: 'idle' })
})

const PACK = { id: 'documents@builtin', name: 'documents', displayName: 'Documents', description: '', enabled: true }
async function conversation(device?: string) {
  const f = await renderFixture(); cleanup.push(f.dispose)
  const on = device ? { device } : {}
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b', { title: '同一台的对话' }), hostSession('c', { title: '别处的对话' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  // 设备只影响列什么，直接写在会话上
  f.app.workspace.store.setState((state) => ({ sessions: new Map([...state.sessions].map(([id, session]) => [id, id === 'c' ? session : { ...session, ...on }])) }))
  const options = () => [...document.querySelectorAll('[role=option]')].map((option) => option.querySelector('[data-suggestion-truncate]')?.textContent)
  const view = () => EditorView.findFromDOM(f.el.querySelector<HTMLElement>('[contenteditable]')!)!
  const show = async (node: ReactNode) => {
    await f.render(node); await settleRender()
    // 输入框挂载时会读一次目录，读完再放测试用的能力包
    await act(async () => f.app.composer.store.setState({ packs: [PACK] as never, loading: false }))
  }
  const type = async (text: string) => { await act(async () => { view().focus(); view().dispatch(view().state.replaceSelection(text), { userEvent: 'input.type' }) }); await settleRender() }
  const press = (key: string) => act(async () => { view().contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  return { ...f, options, show, type, press, session: () => f.app.workspace.getSession('a')! }
}

it('输入框的 @ 菜单：本机列能力包与本机对话，远程设备上只列那台设备的对话', async () => {
  const local = await conversation()
  await local.show(h(Composer, { session: local.session() }))
  await local.type('@')
  expect(local.options()).toEqual(['文档', '同一台的对话', '别处的对话'])
  const remote = await conversation('box')
  await local.render(null)
  await remote.show(h(Composer, { session: remote.session() }))
  await remote.type('@')
  expect(remote.options()).toEqual(['同一台的对话'])
})

it.each([[undefined, ['文档']], ['box', []]])('编辑已发消息的 @ 菜单只列能力包，远程设备（%s）上不开', async (device, expected) => {
  const f = await conversation(device as string | undefined)
  f.app.workspace.updateMessages('a', () => [
    { id: 'u', sessionId: 'a', role: 'user', content: '原话', createdAt: 1, status: 'done', turnId: 'a:1' },
    { id: 'm', sessionId: 'a', role: 'assistant', content: '好', createdAt: 2, status: 'done', turnId: 'a:1' },
  ])
  f.app.threads.beginEdit('a', 'u')
  await f.show(h(MessageEditCard, { sessionId: 'a' }))
  await f.type(' @')
  expect(f.options()).toEqual(expected)
  if (device) return
  await f.press('Escape')
  // 菜单开着时 Esc 只收菜单，再按才取消编辑
  expect([f.options(), !!f.app.threads.editFor('a')]).toEqual([[], true])
  await f.type('文')
  await f.press('Enter')
  expect(f.app.threads.draft('a')?.draft).toBe('原话 [@文档](plugin://documents@builtin) ')
  await f.press('Escape')
  expect(f.app.threads.editFor('a')).toBeUndefined()
})

it('正文在别处被改写后，菜单里过期的候选不再改正文', async () => {
  const f = await conversation()
  await f.show(h(Composer, { session: f.session() }))
  await f.type('看 @')
  await act(async () => { f.app.composer.setText('a', '别处改写的正文') })
  await f.press('Enter')
  expect(f.app.composer.draft('a')?.draft).toBe('别处改写的正文')
  expect(f.options()).toEqual([])
})
