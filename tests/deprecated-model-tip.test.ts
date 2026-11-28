// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelCatalogView } from '@/services/provider.service'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { ComposerToolbar } from '@/components/react/chat/ComposerToolbar'
import { ChatFeatures } from '@/components/react/chat/context'
import { FeatureTipLayer } from '@/components/react/feature-tips/FeatureTipLayer'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { createApplication } from '@/stores/react/application'
import { deprecatedModelTarget } from '@/stores/react/deprecated-model-tip'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import type { FeatureTip } from '@/stores/react/feature-tips'
import { createShell } from '@/stores/react/shell'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren()
})

const model = (id: string, tags: ('recommended' | 'not_recommended')[] = []) => ({ id, name: id.toUpperCase(), reasoningEfforts: [], profile: { tags } })
function catalog(patch: Partial<ModelCatalogView> = {}): ModelCatalogView {
  return {
    providers: [{ name: 'ftai', displayName: 'FTAI', models: [model('old', ['not_recommended']), model('older', ['not_recommended']), model('new', ['recommended'])] }],
    defaultSelection: { providerName: 'ftai', model: 'old' },
    routeDefaultSelection: { providerName: 'ftai', model: 'new' },
    ...patch,
  }
}
const pick = (id: string) => ({ providerName: 'ftai', model: id })
const keyOf = (session: string, id: string) => `deprecated-model:${session}:ftai\0${id}`

async function fixture(options: { features?: readonly FeatureTip[]; dismissed?: string[] } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('CSS', { escape: (value: string) => JSON.stringify(value).slice(1, -1) })
  const f = applicationFixture(), application = createApplication(f.services)
  await application.ready
  // 应用就绪之后再换假时钟：启动流程自己的计时不受影响，提示的启动延时从外壳建好时算起
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const saved = new Map<string, unknown>([['app:first-version', '0'], ['deprecated-model-tips:dismissed', options.dismissed ?? []]])
  const persistence = {
    get: async <T,>(key: string, fallback: T) => (saved.has(key) ? saved.get(key) : fallback) as T,
    set: async <T,>(key: string, value: T) => { saved.set(key, value) },
  }
  const features = createFeatureHost(createFeatureRegistry(), application)
  const shell = createShell(application, features, async () => {}, { tips: { features: options.features ?? [], persistence, version: '0.14.10' } })
  cleanups.push(() => { shell.dispose(); features.dispose(); application.dispose() })
  await act(async () => { await Promise.resolve() })
  return {
    f, application, features, shell, saved,
    tip: () => shell.tips!.store.getState().current,
    sessions(...sessions: ReturnType<typeof hostSession>[]) { f.events.sessions.emit({ ready: true, sessions, sideChats: [] }) },
    models(next: ModelCatalogView) { f.events.models.emit(next) },
    open(id: string) { application.workspace.selectSession(id) },
    advance(ms: number) { vi.advanceTimersByTime(ms) },
  }
}

describe('deprecatedModelTarget', () => {
  it('当前模型不推荐时引去路由给的默认模型；默认模型缺失、不在目录、同样不推荐或就是当前模型时不提示', () => {
    expect(deprecatedModelTarget(catalog(), pick('old'))).toEqual({ target: pick('new'), label: 'NEW' })
    expect(deprecatedModelTarget(catalog(), pick('new'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: undefined }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('missing') }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('older') }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('old') }), pick('old'))).toBeNull()
    // 不看用户上次用的 defaultSelection
    expect(deprecatedModelTarget(catalog({ defaultSelection: pick('older') }), pick('old'))?.target).toEqual(pick('new'))
  })
})

describe('不推荐模型提示', () => {
  it('启动：会话先到、模型目录后到（先只有第三方提供方），等目录齐了再判定，启动 3 秒后出', async () => {
    const t = await fixture()
    t.sessions(hostSession('a', { model: pick('old') }))
    t.open('a')
    t.models({ providers: [{ name: 'byok', displayName: 'BYOK', models: [model('x')] }], defaultSelection: { providerName: 'byok', model: 'x' } })
    t.advance(1_000)
    t.models(catalog())
    t.advance(1_999)
    expect(t.tip()).toBeNull()
    t.advance(1)
    expect(t.tip()).toMatchObject({ key: keyOf('a', 'old'), anchor: 'composer:model', side: 'top', params: { model: 'NEW' } })
    expect(t.tip()?.title).toBeUndefined()
  })

  it('当前对话里手动换到不推荐的模型不提示，切走再切回才提示；切换对话后等 300 毫秒防闪', async () => {
    const t = await fixture()
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('new') }), hostSession('b', { model: pick('new') }))
    t.open('a')
    t.advance(3_000)
    await t.application.workspace.selectModel('a', pick('old'))
    t.advance(10_000)
    expect(t.tip()).toBeNull()
    t.open('b')
    t.advance(10_000)
    expect(t.tip()).toBeNull()
    t.open('a')
    t.advance(299)
    expect(t.tip()).toBeNull()
    t.advance(1)
    expect(t.tip()?.key).toBe(keyOf('a', 'old'))
    // 停留中用户自己换回正常模型：立即收起，不算关掉
    await t.application.workspace.selectModel('a', pick('new'))
    expect(t.tip()).toBeNull()
    // 同一次停留里再手动换回原来的模型也不再提示
    await t.application.workspace.selectModel('a', pick('old'))
    t.advance(10_000)
    expect(t.tip()).toBeNull()
  })

  it('不再提示按模型记在本机，别的不推荐模型照样提示；Esc 只收起这次停留', async () => {
    const t = await fixture()
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('old') }), hostSession('b', { model: pick('older') }), hostSession('c', { model: pick('old') }))
    t.open('a')
    t.advance(3_000)
    t.shell.tips!.dismiss(keyOf('a', 'old'))
    expect(t.tip()).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(t.saved.get('deprecated-model-tips:dismissed')).toEqual(['ftai\0old'])
    // 对 old 不再提示
    t.open('c')
    t.advance(10_000)
    expect(t.tip()).toBeNull()
    // older 照样提示：关掉上一条后隔 5 秒
    t.open('b')
    t.advance(300)
    expect(t.tip()?.key).toBe(keyOf('b', 'older'))
    t.shell.tips!.escape(keyOf('b', 'older'))
    t.advance(10_000)
    expect(t.tip()).toBeNull()
    expect(t.saved.get('deprecated-model-tips:dismissed')).toEqual(['ftai\0old'])
    t.open('a')
    t.open('b')
    t.advance(300)
    expect(t.tip()?.key).toBe(keyOf('b', 'older'))
  })

  it('立即切换把当前对话换到默认模型并收起，不记入不再提示', async () => {
    const t = await fixture()
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('old') }))
    t.open('a')
    t.advance(3_000)
    t.shell.tips!.act(keyOf('a', 'old'))
    expect(t.tip()).toBeNull()
    expect(t.application.workspace.getSession('a')).toMatchObject({ selectedProviderName: 'ftai', selectedModel: 'new' })
    await vi.waitFor(() => expect(t.f.services.session.selectModel).toHaveBeenCalledWith('a', pick('new')))
    expect(t.saved.get('deprecated-model-tips:dismissed')).toEqual([])
  })

  it('立即切换失败时按输入框选模型失败的说法提示', async () => {
    const t = await fixture()
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('old') }))
    t.open('a')
    t.advance(3_000)
    vi.mocked(t.f.services.session.selectModel).mockRejectedValueOnce(new Error('offline'))
    t.shell.tips!.act(keyOf('a', 'old'))
    await vi.waitFor(() => expect(t.application.foundation.notices.store.getState().notice).toMatchObject({ type: 'error', message: t.application.foundation.messages.t('chat.composer.modelChangeFailed') }))
  })

  it('与新功能引导共用一个槽位：新功能引导优先，关掉后隔 5 秒再出模型提示；打开设置时收起', async () => {
    const plugin: FeatureTip = { id: 'plugin-market', since: '0.14.10', anchor: 'rail:plugins', title: 'featureTips.pluginMarket.title', description: 'featureTips.pluginMarket.description', action: { label: 'featureTips.pluginMarket.action', run: () => {} } }
    const t = await fixture({ features: [plugin] })
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('old') }))
    t.open('a')
    t.advance(3_000)
    expect(t.tip()?.key).toBe('feature:plugin-market')
    t.shell.tips!.dismiss('feature:plugin-market')
    t.advance(4_999)
    expect(t.tip()).toBeNull()
    t.advance(1)
    expect(t.tip()?.key).toBe(keyOf('a', 'old'))
    t.shell.openSettings('general')
    expect(t.tip()).toBeNull()
    t.shell.closeSettings()
    t.advance(300)
    expect(t.tip()?.key).toBe(keyOf('a', 'old'))
  })

  it('归档的只读预览、外部应用的会话不提示', async () => {
    const t = await fixture()
    t.models(catalog())
    t.sessions(hostSession('a', { model: pick('new') }), hostSession('z', { model: pick('old'), archived: true }), hostSession('app', { model: pick('old'), app: { profile: 'demo', listed: false } }))
    t.open('a')
    t.application.workspace.previewArchivedSession('z')
    t.advance(10_000)
    expect(t.tip()).toBeNull()
    t.open('app')
    t.advance(10_000)
    expect(t.tip()).toBeNull()
  })
})

it('主对话的模型按钮是锚点，卡片画在它上方；侧边对话的模型按钮不是', async () => {
  const t = await fixture()
  await t.application.foundation.preferences.setLocale('zh-CN')
  t.models(catalog())
  t.sessions(hostSession('a', { model: pick('old') }))
  t.open('a')
  const session = t.application.workspace.getSession('a')!
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  const providers = (content: ReturnType<typeof h>) => h(ApplicationProvider, { application: t.application }, h(CoreMessagesProvider, { messages: t.application.foundation.messages }, h(ShellProvider, { shell: t.shell }, h(ChatFeatures, { host: t.features }, h(TooltipProvider, null, content)))))
  await act(async () => root.render(providers(h('div', null,
    h(ComposerToolbar, { session, menu: null, setMenu: () => {}, attach: () => {} }),
    h(ComposerToolbar, { session: { ...session, id: 'side', ephemeralKind: 'sideChat' }, menu: null, setMenu: () => {}, attach: () => {} }),
    h(FeatureTipLayer, { tips: t.shell.tips! }),
  ))))
  cleanups.unshift(async () => { await act(async () => root.unmount()) })
  const anchors = element.querySelectorAll('[data-feature-tip="composer:model"]')
  expect(anchors).toHaveLength(1)
  // jsdom 不做布局，补一个布局盒让锚点算作在屏幕上
  ;(anchors[0] as HTMLElement).getClientRects = () => [{}] as unknown as DOMRectList
  await act(async () => { t.advance(3_000) })
  const card = document.querySelector('.feature-tip-card')
  expect(card?.textContent).toContain('建议切换到 NEW')
  expect(card?.getAttribute('data-side')).toBe('top')
  expect(anchors[0]!.hasAttribute('data-feature-tip-active')).toBe(true)
})
