import { afterEach, expect, it, vi } from 'vitest'
import type { FileCloseAnswer } from '@/stores/react/panels'
import type { WriteTextCheckedResult } from '@/types/host/files'
import { workbenchFixture } from './helpers/react-workbench'
import { panelsFixture } from './helpers/react-panels'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn())
  vi.unstubAllGlobals()
})

/** 真实的面板与打开文件模型；磁盘在内存里，`.mcp.json` 只能手动保存。 */
async function fixture(initial: Record<string, string>) {
  const disk = new Map(Object.entries(initial))
  const files = {
    async read(path: string) {
      const text = disk.get(path) ?? null
      return { exists: text !== null, isFile: text !== null, isDirectory: false, text, base64: null, mimeType: null, tooLarge: false, sizeBytes: 0 }
    },
    async readChecked(path: string) {
      const text = disk.get(path) ?? null
      return { exists: text !== null, isDirectory: false, tooLarge: false, binary: false, text, hash: text && '#' + text, sizeBytes: 0, hasReplacementChars: false, savesOnlyOnPress: path.endsWith('.mcp.json') }
    },
    async writeChecked(path: string, text: string, expected?: string | null): Promise<WriteTextCheckedResult> {
      const current = disk.get(path)
      if (expected && expected !== '#' + current) return { status: 'conflict', currentHash: '#' + current }
      disk.set(path, text)
      return { status: 'ok', hash: '#' + text, sizeBytes: 0 }
    }
  }
  const f = await panelsFixture(cleanup, {}, undefined, { app: { workbench: { ...workbenchFixture().workbench, files: files as never } } })
  const { panels, app } = f
  const tabs = () => panels.current().side.flatMap(tab => tab.kind === 'file' ? [tab] : [])
  return {
    ...f, disk, tabs,
    paths: () => tabs().map(tab => tab.path),
    /** 打开标签并像文件面板那样取得文件。 */
    async open(path: string, preview = false) {
      panels.openFile(path, undefined, preview)
      const file = app.workbench!.files.open(path)
      await file.load()
      return { file, id: tabs().find(tab => tab.path === path)!.id }
    },
    /** 等到弹出询问，核对原因并作答；所有写入都已结束后返回。 */
    async answer(reason: string, answer: FileCloseAnswer) {
      await settled()
      expect(panels.store.getState().fileClosePrompt?.reason).toBe(reason)
      panels.answerFileClose(answer)
      await settled()
    }
  }
}
/** 内存磁盘没有真正的等待，让排着的 Promise 全部跑完即可。 */
const settled = () => new Promise(resolve => setImmediate(resolve))

it('关标签：会自动保存的改动先写完再关，不询问', async () => {
  const f = await fixture({ '/repo/a': 'old' }), a = await f.open('/repo/a')
  a.file.edit('new')
  f.panels.close([a.id])
  await settled()
  expect(f.panels.store.getState().fileClosePrompt).toBeNull()
  expect(f.paths()).toEqual([])
  expect(f.disk.get('/repo/a')).toBe('new')
})

it.each([
  ['save', [], 'new'],
  ['discard', [], 'old'],
  ['cancel', ['/repo/.mcp.json'], 'old']
] as const)('关掉手动保存的文件时询问：%s', async (answer, left, saved) => {
  const f = await fixture({ '/repo/.mcp.json': 'old' }), a = await f.open('/repo/.mcp.json')
  a.file.edit('new')
  f.panels.close([a.id])
  await f.answer('manual', answer)
  expect(f.paths()).toEqual(left)
  expect(f.disk.get('/repo/.mcp.json')).toBe(saved)
  expect(f.app.workbench!.files.unsaved('/repo/.mcp.json')).toBe(answer === 'cancel' ? 'manual' : null)
})

it('保存时遇到冲突：不关，改问是否放弃', async () => {
  const f = await fixture({ '/repo/.mcp.json': 'old' }), a = await f.open('/repo/.mcp.json')
  a.file.edit('mine')
  f.disk.set('/repo/.mcp.json', 'theirs')
  f.panels.close([a.id])
  await f.answer('manual', 'save')
  expect(f.paths()).toEqual(['/repo/.mcp.json'])
  await f.answer('conflict', 'discard')
  expect(f.paths()).toEqual([])
  expect(f.disk.get('/repo/.mcp.json')).toBe('theirs')
})

it('一次关多个：中途取消时一个都不关，已选「不保存」的改动也还在', async () => {
  const f = await fixture({ '/repo/x/.mcp.json': 'x', '/repo/y/.mcp.json': 'y', '/repo/a': 'a' })
  const x = await f.open('/repo/x/.mcp.json'), y = await f.open('/repo/y/.mcp.json'), a = await f.open('/repo/a')
  x.file.edit('x2')
  y.file.edit('y2')
  f.panels.close([a.id, x.id, y.id])
  await f.answer('manual', 'discard')
  await f.answer('manual', 'cancel')
  expect(f.paths()).toHaveLength(3)
  expect(x.file.unsaved()).toBe('manual')
  expect(f.panels.current().sideActive).toBe(y.id)
})

it('两个会话开着同一个文件：关掉一个不询问，改动留给另一个；关最后一个才问', async () => {
  const f = await fixture({ '/repo/.mcp.json': 'old' }), first = await f.open('/repo/.mcp.json')
  f.app.workspace.selectSession('b')
  const second = await f.open('/repo/.mcp.json')
  second.file.edit('new')
  f.panels.close([second.id])
  second.file.release()
  await settled()
  expect(f.paths()).toEqual([])
  expect(f.panels.store.getState().fileClosePrompt).toBeNull()
  f.app.workspace.selectSession('a')
  expect(first.file.store.getState().text).toBe('new')
  f.panels.close([first.id])
  await f.answer('manual', 'cancel')
  expect(first.file.unsaved()).toBe('manual')
})

it('询问期间切到别的会话按取消处理，不改动那边的面板', async () => {
  const f = await fixture({ '/repo/.mcp.json': 'old' }), a = await f.open('/repo/.mcp.json')
  a.file.edit('new')
  f.panels.close([a.id])
  f.app.workspace.selectSession('b')
  await settled()
  expect(f.panels.store.getState().fileClosePrompt).toBeNull()
  expect(f.panels.current().open).toBe(false)
  expect(f.panels.find(a.id)).toBeDefined()
})

it('换文件：能保存的写完后在原标签换，存不了的留在原标签、新文件另开', async () => {
  const f = await fixture({ '/repo/a': 'a', '/repo/b': 'b', '/repo/.mcp.json': 'm' }), a = await f.open('/repo/a')
  a.file.edit('a2')
  f.panels.updateFile(a.id, '/repo/.mcp.json')
  await settled()
  expect(f.disk.get('/repo/a')).toBe('a2')
  expect(f.tabs()).toMatchObject([{ id: a.id, path: '/repo/.mcp.json' }])
  const manual = await f.open('/repo/.mcp.json')
  manual.file.edit('m2')
  f.panels.updateFile(a.id, '/repo/b')
  expect(f.paths()).toEqual(['/repo/.mcp.json', '/repo/b'])
  expect(manual.file.unsaved()).toBe('manual')
})

it('链接共用的预览标签里有存不了的改动时另开一个，之后的链接复用新开的', async () => {
  const f = await fixture({ '/repo/a': 'a', '/repo/b': 'b', '/repo/.mcp.json': 'm' }), manual = await f.open('/repo/.mcp.json', true)
  manual.file.edit('m2')
  f.panels.openFile('/repo/a', undefined, true)
  f.panels.openFile('/repo/b', undefined, true)
  expect(f.paths()).toEqual(['/repo/.mcp.json', '/repo/b'])
})

it('改名文件夹：各会话里开着的标签与没保存的改动都跟到新路径', async () => {
  const f = await fixture({ '/repo/d/.mcp.json': 'm', '/repo/a': 'a' }), manual = await f.open('/repo/d/.mcp.json')
  f.app.workspace.selectSession('b')
  await f.open('/repo/d/.mcp.json')
  await f.open('/repo/a')
  manual.file.edit('m2')
  await f.panels.renameFile('/repo/d', async () => '/repo/e')
  expect(f.paths()).toEqual(['/repo/e/.mcp.json', '/repo/a'])
  f.app.workspace.selectSession('a')
  expect(f.paths()).toEqual(['/repo/e/.mcp.json'])
  expect(f.app.workbench!.files.unsaved('/repo/e/.mcp.json')).toBe('manual')
})
