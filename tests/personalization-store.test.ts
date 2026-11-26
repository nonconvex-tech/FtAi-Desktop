import { afterEach, expect, test } from 'vitest'
import { PersonalizationError } from '@/services/personalization.service'
import { DEFAULT_PERSONALIZATION } from '@/stores/react/personalization'
import { settingsFixture } from './helpers/react-settings'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()) })
const notice = (f: Awaited<ReturnType<typeof settingsFixture>>) => f.app.foundation.notices.store.getState().notice?.message

test('读出回复风格，改一项时把整份交给宿主，以宿主返回的为准', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const model = f.app.personalization!
  await model.load()
  expect(model.store.getState().settings).toEqual(DEFAULT_PERSONALIZATION)
  expect(await model.update({ warmth: 'more' })).toBe(true)
  expect(f.personalization.personalization.set).toHaveBeenCalledWith({ ...DEFAULT_PERSONALIZATION, warmth: 'more' })
  expect(model.store.getState().settings?.warmth).toBe('more')
  // 保存失败：界面仍是保存前的值
  f.personalization.personalization.set.mockRejectedValueOnce(new PersonalizationError('failed', 'connection closed'))
  expect(await model.update({ emoji: 'less' })).toBe(false)
  expect(model.store.getState().settings?.emoji).toBe('default')
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.errors.saveFailed'))
})

test('设置文件写坏时照实显示默认值并带上原因；连接失败时只给重试', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const model = f.app.personalization!
  f.personalization.personalization.get.mockRejectedValueOnce(new PersonalizationError('stateUnreadable', 'personalization.json is not valid'))
  await model.load()
  expect(model.store.getState()).toMatchObject({ settings: DEFAULT_PERSONALIZATION, loadFailed: false })
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.errors.stateUnreadable', { detail: 'personalization.json is not valid' }))

  const g = await settingsFixture(); cleanup.push(g.app.dispose)
  g.personalization.personalization.get.mockRejectedValueOnce(new PersonalizationError('failed', 'connection closed'))
  await g.app.personalization!.load()
  expect(g.app.personalization!.store.getState()).toMatchObject({ settings: null, loadFailed: true })
  expect(await g.app.personalization!.update({ warmth: 'more' })).toBe(false)
  expect(g.personalization.personalization.set).not.toHaveBeenCalled()
})

test('个人指令保存后换成宿主读回的内容；超长时提示上限', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const model = f.app.personalization!
  expect(await model.saveInstructions('先给结论')).toBe(true)
  expect(model.store.getState().instructions?.content).toBe('先给结论')
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.instructions.saved'))
  f.personalization.personalization.setInstructions.mockRejectedValueOnce(new PersonalizationError('instructionsTooLong', '8000'))
  expect(await model.saveInstructions('x'.repeat(9000))).toBe(false)
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.errors.instructionsTooLong', { max: 8000 }))
  expect(model.store.getState().instructions?.content).toBe('先给结论')
})

test('按项目列出记忆，删一条或全部之后重读这个项目；换项目时旧结果不写进来', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const model = f.app.personalization!
  const entry = { name: 'pnpm', title: 'Package manager', description: 'Use pnpm.' }
  let release!: (value: typeof entry[]) => void
  f.personalization.memory.list
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    .mockResolvedValueOnce([])
  const slow = model.loadMemories('/a')
  await model.loadMemories('/b')
  release([entry])
  await slow
  expect(model.store.getState()).toMatchObject({ memoryProject: '/b', memories: [] })

  f.personalization.memory.list.mockResolvedValueOnce([entry]).mockResolvedValueOnce([])
  await model.loadMemories('/a')
  expect(model.store.getState().memories).toEqual([entry])
  expect(await model.removeMemories('/a', 'pnpm')).toBe(true)
  expect(f.personalization.memory.remove).toHaveBeenCalledWith('/a', 'pnpm')
  await Promise.resolve()
  expect(f.personalization.memory.list).toHaveBeenLastCalledWith('/a')
  expect(await model.removeMemories('/a')).toBe(true)
  expect(f.personalization.memory.clear).toHaveBeenCalledWith('/a')
})

test('账号全局记忆与审阅式手动整理：预览、确认应用后刷新并提示，过期预览自动清掉', async () => {
  const { AutoMemoryError } = await import('@/services/auto-memory.service')
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const model = f.app.personalization!
  const target = { scope: 'account' as const }
  const entry = { name: 'tone', title: 'Tone', description: 'Be concise.' }
  f.personalization.memory.list.mockResolvedValueOnce([entry]).mockResolvedValueOnce([entry])
  await model.loadMemories(target)
  expect(model.store.getState()).toMatchObject({ memoryScope: 'account', memoryProject: null, memories: [entry] })

  const preview = {
    previewId: 'preview-42',
    scope: 'account' as const,
    summary: 'Merged 2 notes.',
    upserts: [{ name: 'tone', action: 'update', title: 'Tone', description: 'Be concise.', memoryType: 'user', content: 'Short answers.' }],
    deletes: [{ name: 'dup', title: 'Dup', reason: 'Duplicate' }],
    unchangedCount: 0,
    hasChanges: true,
  }
  f.personalization.memory.previewConsolidation!.mockResolvedValueOnce(preview)
  f.personalization.memory.applyConsolidation!.mockResolvedValueOnce({ created: 0, updated: 1, deleted: 1, summary: 'Merged 2 notes.' })
  expect(await model.previewConsolidation(target)).toEqual(preview)
  expect(model.store.getState().consolidationPreview).toEqual(preview)
  expect(await model.applyConsolidation()).toBe(true)
  expect(f.personalization.memory.applyConsolidation).toHaveBeenCalledWith('preview-42')
  expect(model.store.getState().consolidationPreview).toBeNull()
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.memory.consolidate.applied', { updated: 1, deleted: 1 }))

  // 审阅期间发生并发修改：清除过期预览并提示重试
  f.personalization.memory.previewConsolidation!.mockResolvedValueOnce(preview)
  f.personalization.memory.applyConsolidation!.mockRejectedValueOnce(new AutoMemoryError('stalePreview', 'changed'))
  await model.previewConsolidation(target)
  expect(await model.applyConsolidation()).toBe(false)
  expect(model.store.getState().consolidationPreview).toBeNull()
  expect(notice(f)).toBe(f.app.foundation.messages.t('settings.personalization.memory.consolidate.errors.stalePreview'))
})

test('新对话的联网搜索按设置页的默认值，输入框里切换某个对话不改默认值', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  const workspace = f.app.workspace
  expect(workspace.store.getState().defaultWebSearch).toBe(true)
  await workspace.setDefaultWebSearch(false)
  expect(f.services.foundation.persistence.set).toHaveBeenCalledWith('session:web-search-default', false)
  expect(workspace.newChat()).toBe(true)
  const id = workspace.store.getState().currentSessionId!
  expect(workspace.getSession(id)?.webSearchEnabled).toBe(false)
  await workspace.setWebSearch(id, true)
  expect(workspace.store.getState().defaultWebSearch).toBe(false)
})
