// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { createFeatureActions } from '@/stores/react/feature-actions'
import { applicationFixture, hostSession } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose())
  vi.unstubAllGlobals()
})
async function fixture() {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  app.browserRuntime.setLayer(document.createElement('div'))
  await vi.waitFor(() =>
    expect(app.browserTools.store.getState().executorReady).toBe(true),
  )
  f.events.models.emit({
    providers: [
      {
        name: 'p',
        displayName: 'P',
        models: [{ id: 'm', name: 'M', reasoningEfforts: [] }],
      },
    ],
    defaultSelection: { providerName: 'p', model: 'm' },
  })
  const catalog = (archived = true) => ({
    ready: true,
    sessions: [hostSession('normal'), hostSession('source', { archived })],
    sideChats: [],
  })
  f.events.sessions.emit(catalog())
  app.workspace.selectSession('normal')
  await app.chat.ensureHistory('normal')
  app.workspace.updateLocal('source', { draft: 'retained archived draft' })
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features)
  features.start()
  registry.register({
    id: 'source-view',
    name: () => '',
    description: () => '',
  })
  const registration = registry.store.getState().registrations[0]!,
    actions = createFeatureActions(app, shell, registration, {}, () => true)
  cleanup.push(() => {
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
  })
  return { ...f, app, shell, actions, catalog }
}
it('显式来源导航只读打开归档记录，普通入口仍拒绝；既不取消归档也不提交模型输入', async () => {
  const f = await fixture()
  expect(f.app.workspace.selectSession('source')).toBe(false)
  expect(f.app.chatNavigation.openSession('source')).toBe(false)
  expect(await f.actions.openSession('source')).toBe(true)
  expect(f.app.workspace.store.getState()).toMatchObject({
    currentSessionId: 'source',
    previewArchivedId: 'source',
  })
  expect(f.app.workspace.getSession('source')).toMatchObject({ archived: true })
  expect(f.app.workspace.drafts.get('source')).toMatchObject({ draft: 'retained archived draft' })
  expect(f.app.sending.canSubmit('source')).toBe(false)
  expect(await f.app.composer.requestSubmit('source')).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.services.session.unarchive).not.toHaveBeenCalled()
  expect(f.services.foundation.persistence.set).not.toHaveBeenCalledWith('session:current-id', 'source')
  f.events.sessions.emit(f.catalog())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('source')
})
it('只读来源可在窗口历史中前进/后退，回到普通聊天恢复原门禁；恢复归档后清掉预览身份', async () => {
  const f = await fixture()
  expect(await f.actions.openSession('source')).toBe(true)
  await Promise.resolve()
  f.app.chatNavigation.openSession('normal')
  await Promise.resolve()
  expect(f.app.workspace.store.getState().previewArchivedId).toBeNull()
  f.shell.history.back()
  expect(f.app.workspace.store.getState()).toMatchObject({
    currentSessionId: 'source',
    previewArchivedId: 'source',
  })
  f.shell.history.forward()
  expect(f.app.workspace.store.getState().currentSessionId).toBe('normal')
  expect(await f.actions.openSession('source')).toBe(true)
  f.events.sessions.emit(f.catalog(false))
  expect(f.app.workspace.store.getState().previewArchivedId).toBeNull()
  f.events.sessions.emit(f.catalog(true))
  expect(f.app.workspace.store.getState().currentSessionId).not.toBe('source')
})
