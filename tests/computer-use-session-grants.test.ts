// @vitest-environment jsdom
import { Context } from 'cordis'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import contract from '../apps/rust-host/plugins/computer-use/tests/fixtures/session-grants-contract.json'
import zh from '../packages/plugins/computer-use/src/client/i18n/zh-CN'
import en from '../packages/plugins/computer-use/src/client/i18n/en-US'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { chatSummaryVisible } from '@/stores/react/chat-summary'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Workspace } from '@/components/react/chat/Workspace'
import { FeatureSlot } from '@/components/react/FeatureSlot'
import { logger } from '@/lib/logger'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'

/**
 * 电脑操控在对话「来源」卡片里的「电脑操控」区块（apps/computer-use/README.md）。
 *
 * 用真的 Cordis 上下文挂上应用的功能服务（`ftaiFeatures`）与 Rust 宿主插件的桥（`services/rust/plugin-remote.rust.ts`），
 * 激活电脑操控插件的界面一半（`packages/plugins/computer-use/src/client/index.ts`），渲染它注册的 `chatSummary`；
 * 宿主连接换成桩，桩上按宿主协议收发（方法名、按名字的参数、流推来的列表）。`@ftai/plugin-sdk/app` 换成应用真实的公开实现，
 * 同运行时的加载器。
 *
 * - 区块：标题、数量、顺序、悬停的包名；没有授权不渲染；流推来新列表立刻更新；
 * - 撤销：按会话与包名调用、进行中转圈、失败保留这一行并弹应用的提示条；
 * - 跨边界契约：与 Rust 一侧（apps/rust-host/plugins/computer-use/tests/session_grants.rs）读同一份
 *   `session-grants-contract.json`，锁住方法名、参数字段与列表元素的字段；
 * - 文案：中英各三条；
 * - 远程设备上的会话：应用整张收起摘要卡，插件的区块不渲染。
 */

const host = vi.hoisted(() => ({
  push: undefined as ((namespaces: unknown) => void) | undefined,
  request: vi.fn<(method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}))

vi.mock('../packages/client/app/src/client/services/rust/rust-client', async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
  rustWatch: (_method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.push = onItem
    return () => {}
  },
}))
// 插件的行今天不可点（不给 onClick），每行只有撤销一个按钮。打开这个开关时给插件的每一行补上 onClick，应用的
// ChatSummaryRow 随之把行主体画成按钮，每行两个按钮（整行一个、撤销一个）：看焦点交接是按包名找行，不是数第几个按钮。
// 行仍由应用真实的组件画，开关只改插件传进去的 props。
const clickableRows = vi.hoisted(() => ({ on: false }))
// SDK 的 /app 运行时由应用的公开入口提供（构建时改写为 @ftai/client-app）：这里换成应用真实的实现。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => {
  const app = await import('@/public-api')
  const { createElement } = await import('react')
  type RowProps = Parameters<typeof app.ChatSummaryRow>[0]
  return {
    ...app,
    ChatSummaryRow: (props: RowProps) =>
      createElement(app.ChatSummaryRow, clickableRows.on && !props.onClick ? { ...props, onClick: () => {} } : props),
  }
})
// 埋点由应用的内部入口提供；这里只要插件能调到它。
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({ track: vi.fn() }))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { RustHostError } = await import('../packages/client/app/src/client/services/rust/rust-client')
const { provideRustPluginRemotes } = await import('../packages/client/app/src/client/services/rust/plugin-remote.rust')
const computerUse = await import('../packages/plugins/computer-use/src/client/index')

const CALCULATOR = { bundleId: 'com.apple.calculator', name: '计算器' }
const TEXT_EDIT = { bundleId: 'com.apple.TextEdit', name: '文本编辑' }
const NOTES = { bundleId: 'com.apple.Notes', name: '备忘录' }
// 英文标题与插件设置页一致。
const TITLE = { 'zh-CN': '电脑操控', 'en-US': 'Computer use' } as const
const FAILED = { 'zh-CN': '撤销失败，请稍后重试', 'en-US': "Couldn't revoke. Try again later." } as const
type Locale = keyof typeof TITLE
// 撤销按钮的 tooltip 与读屏名带上应用名：文案里用插值 {name}，插件按行填进应用显示名。
const REVOKE_TEMPLATE = { 'zh-CN': '撤销「{name}」的本对话授权', 'en-US': 'Revoke “{name}” for this conversation' } as const
const revokeLabel = (name: string, locale: Locale = 'zh-CN') => REVOKE_TEMPLATE[locale].replace('{name}', name)

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  host.request.mockReset()
  host.stream.mockReset()
  host.push = undefined
  clickableRows.on = false
  document.body.replaceChildren()
})

/** 排空一轮微任务与计时器：流的推送、remote 的结果信封都要过几跳 Promise。 */
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)) })

/** 宿主协议上打开的一个 `watchSessionGrants` 流。 */
interface Opened {
  params: unknown
  push(items: unknown): void
  signal: AbortSignal | undefined
}

async function fixture(locale: Locale = 'zh-CN') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const app = createApplication(applicationFixture().services)
  await app.ready
  await app.foundation.preferences.setLocale(locale)
  const platform = createFeaturePlatform()
  platform.messages.apply(locale)
  const root = new Context()
  new FeatureService(root, platform)

  const opened: Opened[] = []
  host.stream.mockImplementation((method, params, onItem, signal) => {
    if (method === contract.watch.method) opened.push({ params, push: onItem, signal })
    // 宿主的流不会自己结束，取消时安静收尾。
    return new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }) })
  })
  host.request.mockResolvedValue(null)

  const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
  await bridge
  // 第一份清单到了：核心插件的命名空间（含 ftaiComputerUse）挂上。
  host.push!([])
  const plugin = root.plugin(computerUse as never)
  await plugin
  const feature = () => platform.registry.store.getState().registrations.find(registration => registration.feature.id === 'computer-use')?.feature
  await vi.waitFor(() => { expect(feature()).toBeDefined() })

  const element = document.createElement('div')
  document.body.append(element)
  const reactRoot = createRoot(element)
  cleanups.push(async () => {
    await act(async () => reactRoot.unmount())
    element.remove()
    await plugin.dispose()
    await bridge.dispose()
    platform.dispose()
    app.dispose()
  })

  /**
   * 渲染插件注册的区块（「来源」卡片按注册顺序把它排在应用自己的信息之后，props 只有会话 id），以及插件注册的
   * 全局浮层：真实应用里浮层画在 AppShell 的 overlay 插槽，一直挂着，不随区块换会话重挂。
   */
  async function render(sessionId: string) {
    const Section = feature()?.chatSummary, Overlay = feature()?.overlay
    expect(Section, '电脑操控插件要经 chatSummary 注册「来源」卡片里的区块').toBeDefined()
    await act(async () => reactRoot.render(
      h(ApplicationProvider, { application: app },
        h(CoreMessagesProvider, { messages: app.foundation.messages },
          h(TooltipProvider, null, h('aside', null, h(Section!, { sessionId })), Overlay ? h(Overlay) : null)))))
    await settle()
  }

  /** 宿主在当前打开着的流上推一份列表。 */
  async function push(items: unknown) {
    await vi.waitFor(() => { expect(live().length, '区块要订阅 ftaiComputerUse.watchSessionGrants').toBeGreaterThan(0) })
    await act(async () => { live().at(-1)!.push(items) })
    await settle()
  }
  const live = () => opened.filter(stream => stream.signal?.aborted !== true)

  return { app, element, render, push, opened }
}

/** 区块的外壳（ChatSummarySection 的 section）。 */
const section = (element: HTMLElement) => element.querySelector('section')

/** 只含这段文字的最内层元素。 */
const leaf = (element: HTMLElement, text: string) =>
  [...element.querySelectorAll<HTMLElement>('*')].find(node => node.childElementCount === 0 && node.textContent === text)

/** 指针移到写着 `name` 的那一行上，交回这一行的撤销按钮（按读屏名找，只在这一行里找）。 */
async function revokeButtonOf(element: HTMLElement, name: string, label: string = revokeLabel(name)) {
  const text = leaf(element, name)
  if (!text) return null
  await act(async () => {
    text.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
    text.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
  for (let node: HTMLElement | null = text; node && node !== element; node = node.parentElement) {
    const buttons = node.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)
    if (buttons.length === 1) return buttons[0]!
    if (buttons.length > 1) return null
  }
  return null
}

const requests = (method: string) => host.request.mock.calls.filter(call => call[0] === method).map(call => call[1])

/** 键盘聚焦：jsdom 不判定 :focus-visible，由这里给出。 */
async function keyboardFocus(target: HTMLElement) {
  const matches = Element.prototype.matches
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector)
  })
  await act(async () => { target.focus() })
  await settle()
}

/** 写着 `name` 的那一行的撤销按钮在不在转圈；找不到按钮直接失败，免得「没有按钮」被当成「没在转圈」。 */
async function spinning(element: HTMLElement, name: string, label?: string) {
  const button = await revokeButtonOf(element, name, label)
  expect(button, `「${name}」这一行要有撤销按钮`).not.toBeNull()
  return button!.querySelector('.animate-spin') !== null
}

describe('「来源」卡片里的「电脑操控」区块', () => {
  it('有授权时列出：标题「电脑操控」加数量，按推来的顺序列出应用名，悬停显示包名', async () => {
    const f = await fixture()
    await f.render('s1')
    expect(host.stream.mock.calls.map(call => call.slice(0, 2))).toContainEqual(['ftaiComputerUse.watchSessionGrants', { sessionId: 's1' }])

    await f.push([CALCULATOR, TEXT_EDIT])
    const block = section(f.element)
    expect(block, '有授权时要渲染区块').not.toBeNull()
    expect(block!.querySelector('h3')?.textContent).toBe('电脑操控')
    expect(block!.querySelector('header')?.textContent?.replace('电脑操控', '').trim()).toBe('2')
    const text = block!.textContent ?? ''
    expect(text.indexOf('计算器')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('计算器'), '按推来的顺序（宿主按授权时间排好）').toBeLessThan(text.indexOf('文本编辑'))
    expect(block!.querySelector(`[title="${CALCULATOR.bundleId}"]`)?.textContent).toContain('计算器')
    expect(block!.querySelector(`[title="${TEXT_EDIT.bundleId}"]`)?.textContent).toContain('文本编辑')
    // 每一行都有撤销按钮，读屏名带上这一行的应用名：「撤销「计算器」的本对话授权」
    expect(await revokeButtonOf(f.element, '计算器')).not.toBeNull()
    expect(await revokeButtonOf(f.element, '文本编辑')).not.toBeNull()
  })

  it('撤销按钮的读屏名与 tooltip 都带上这一行的应用名', async () => {
    const f = await fixture()
    await f.render('s1')
    await f.push([CALCULATOR, TEXT_EDIT])
    const button = await revokeButtonOf(f.element, '计算器')
    expect(button, `读屏名是「${revokeLabel('计算器')}」`).not.toBeNull()
    expect(await revokeButtonOf(f.element, '文本编辑'), '每一行带自己的应用名').not.toBeNull()
    await keyboardFocus(button!)
    const tooltip = document.querySelector('[role="tooltip"]')?.textContent
    expect(tooltip === revokeLabel('计算器') || button!.title === revokeLabel('计算器'), `tooltip 应是「${revokeLabel('计算器')}」，得到 ${String(tooltip)}`).toBe(true)
  })

  it('没有授权时不渲染；流推来新列表后立刻更新', async () => {
    const f = await fixture()
    await f.render('s1')
    await f.push([])
    expect(section(f.element), '没有授权时不渲染区块').toBeNull()
    expect(f.element.querySelector('aside')?.textContent).toBe('')

    await f.push([CALCULATOR])
    expect(section(f.element)?.textContent).toContain('计算器')
    expect(section(f.element)?.querySelector('header')?.textContent?.replace('电脑操控', '').trim()).toBe('1')

    await f.push([CALCULATOR, TEXT_EDIT])
    expect(section(f.element)?.querySelector('header')?.textContent?.replace('电脑操控', '').trim()).toBe('2')

    await f.push([TEXT_EDIT])
    expect(section(f.element)?.textContent).not.toContain('计算器')
    expect(section(f.element)?.textContent).toContain('文本编辑')

    // 撤销后再授权：宿主把它排到最后，界面照推来的顺序
    await f.push([TEXT_EDIT, CALCULATOR])
    const text = section(f.element)?.textContent ?? ''
    expect(text.indexOf('文本编辑')).toBeLessThan(text.indexOf('计算器'))

    await f.push([])
    expect(section(f.element)).toBeNull()
  })

  it('点撤销按钮按会话与包名调用撤销方法，进行中这一行转圈，宿主推来新列表后这一行消失', async () => {
    const f = await fixture()
    const reply = deferred<unknown>()
    host.request.mockImplementation(method => method === 'ftaiComputerUse.revokeSessionGrant' ? reply.promise : Promise.resolve(null))
    await f.render('s1')
    await f.push([CALCULATOR, TEXT_EDIT])

    const button = await revokeButtonOf(f.element, '计算器')
    expect(button, '这一行要有「撤销「计算器」的本对话授权」按钮').not.toBeNull()
    await act(async () => { button!.click() })
    await settle()
    expect(requests('ftaiComputerUse.revokeSessionGrant')).toEqual([{ sessionId: 's1', bundleId: CALCULATOR.bundleId }])

    expect(await spinning(f.element, '计算器'), '撤销进行中这一行转圈').toBe(true)
    expect(await spinning(f.element, '文本编辑'), '别的行不转圈').toBe(false)

    // 进行中按钮禁用，再点也不会第二次调用撤销。
    const pending = await revokeButtonOf(f.element, '计算器')
    expect(pending?.disabled, '撤销进行中按钮禁用').toBe(true)
    await act(async () => { pending!.click() })
    await settle()
    expect(requests('ftaiComputerUse.revokeSessionGrant'), '进行中再点不会重复撤销').toHaveLength(1)

    await act(async () => { reply.resolve(null) })
    await settle()
    await f.push([TEXT_EDIT])
    expect(section(f.element)?.textContent).not.toContain('计算器')
    expect(section(f.element)?.textContent).toContain('文本编辑')
  })

  // 会话写不进去（session_not_writable）与别的写入失败（revoke_failed）提示相同。
  it.each(['session_not_writable', 'revoke_failed'])('撤销失败（%s）时这一行保留，弹出「撤销失败，请稍后重试」，不再转圈、按钮恢复可点', async code => {
    const f = await fixture()
    host.request.mockImplementation(async method => {
      if (method === 'ftaiComputerUse.revokeSessionGrant') throw new RustHostError(code, 'the revoke record could not be written')
      return null
    })
    await f.render('s1')
    await f.push([CALCULATOR])

    const button = await revokeButtonOf(f.element, '计算器')
    expect(button).not.toBeNull()
    await act(async () => { button!.click() })
    await settle()

    expect(requests('ftaiComputerUse.revokeSessionGrant')).toEqual([{ sessionId: 's1', bundleId: CALCULATOR.bundleId }])
    expect(section(f.element)?.textContent, '失败时这一行保留').toContain('计算器')
    expect(f.app.foundation.notices.store.getState().notice).toMatchObject({ type: 'error', message: '撤销失败，请稍后重试' })
    expect(await spinning(f.element, '计算器'), '失败之后不再转圈').toBe(false)
    expect((await revokeButtonOf(f.element, '计算器'))?.disabled, '失败之后可以再试').toBe(false)
  })
})

describe('跨边界契约（与 Rust 一侧共用 session-grants-contract.json）', () => {
  it('插件经应用的桥发到宿主协议上的方法名与参数同契约；按契约的元素字段渲染', async () => {
    const session = contract.watch.params.sessionId
    expect(contract.revoke.params.sessionId, '契约里两个方法说的是同一个会话').toBe(session)
    expect(contract.revoke.params.bundleId).toBe(contract.item.bundleId)

    const f = await fixture()
    await f.render(session)
    expect(host.stream.mock.calls.map(call => call.slice(0, 2))).toContainEqual([contract.watch.method, contract.watch.params])

    // 元素用契约里的字段名；名字换成与包名不同的，才看得出行上显示 name、悬停显示 bundleId。
    await f.push([{ ...contract.item, name: '契约应用' }])
    const block = section(f.element)
    expect(block?.textContent).toContain('契约应用')
    expect(block?.querySelector(`[title="${contract.item.bundleId}"]`)).not.toBeNull()

    const button = await revokeButtonOf(f.element, '契约应用')
    expect(button).not.toBeNull()
    await act(async () => { button!.click() })
    await settle()
    expect(host.request.mock.calls.map(call => call.slice(0, 2))).toContainEqual([contract.revoke.method, contract.revoke.params])
  })
})

describe('文案', () => {
  /** 文案树的全部叶子值。 */
  const values = (messages: object): string[] =>
    Object.values(messages).flatMap(value => typeof value === 'string' ? [value] : values(value as object))

  it('中文：区块标题、撤销按钮、撤销失败', () => {
    expect(values(zh)).toEqual(expect.arrayContaining([TITLE['zh-CN'], REVOKE_TEMPLATE['zh-CN'], FAILED['zh-CN']]))
  })

  it('英文：区块标题、撤销按钮、撤销失败', () => {
    expect(values(en)).toEqual(expect.arrayContaining([TITLE['en-US'], REVOKE_TEMPLATE['en-US'], FAILED['en-US']]))
  })

  it('英文界面里区块标题、按钮读屏名与失败提示都是英文', async () => {
    const f = await fixture('en-US')
    host.request.mockImplementation(async method => {
      if (method === 'ftaiComputerUse.revokeSessionGrant') throw new RustHostError('session_not_writable', 'locked')
      return null
    })
    await f.render('s1')
    await f.push([{ bundleId: 'com.apple.calculator', name: 'Calculator' }])
    expect(section(f.element)?.querySelector('h3')?.textContent).toBe(TITLE['en-US'])
    const button = await revokeButtonOf(f.element, 'Calculator', revokeLabel('Calculator', 'en-US'))
    expect(button, `按钮的读屏名是「${revokeLabel('Calculator', 'en-US')}」`).not.toBeNull()
    await act(async () => { button!.click() })
    await settle()
    expect(f.app.foundation.notices.store.getState().notice?.message).toBe(FAILED['en-US'])
  })
})

/**
 * 整个聊天工作区：应用的 Workspace（含真实的输入框与「来源」卡片），卡片里是电脑操控插件真实注册的区块。
 * 「回到输入框」按应用输入框的现成标记判定：`[data-chat-session=<会话>] [data-composer-editor]`（SearchDialog 收尾时也按它找）。
 * `sessions` 是工作区里的会话，先打开第一个；`switchTo` 同侧栏点选，应用按会话重挂「来源」卡片与输入框。
 */
async function workspaceFixture(sessions: readonly string[] = ['local']) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal('CSS', {})
  const fx = applicationFixture(), app = createApplication(fx.services)
  await app.ready
  await app.foundation.preferences.setLocale('zh-CN')
  const model = { providerName: 'p', model: 'm' }
  fx.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: model })
  fx.events.sessions.emit({ ready: true, sessions: sessions.map(id => hostSession(id, { model })), sideChats: [] })

  const platform = createFeaturePlatform()
  platform.messages.apply('zh-CN')
  const root = new Context()
  new FeatureService(root, platform)
  const opened: Opened[] = []
  host.stream.mockImplementation((method, params, onItem, signal) => {
    if (method === contract.watch.method) opened.push({ params, push: onItem, signal })
    return new Promise<void>(resolve => { signal?.addEventListener('abort', () => resolve(), { once: true }) })
  })
  host.request.mockResolvedValue(null)
  const bridge = root.plugin({ name: 'client', apply: (ctx: Context) => { provideRustPluginRemotes(ctx) } })
  await bridge
  host.push!([])
  const plugin = root.plugin(computerUse as never)
  await plugin
  await vi.waitFor(() => { expect(platform.registry.store.getState().registrations.some(registration => registration.feature.id === 'computer-use')).toBe(true) })

  const features = createFeatureHost(platform.registry, app), shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const reactRoot = createRoot(element)
  cleanups.push(async () => {
    await act(async () => reactRoot.unmount())
    element.remove()
    shell.dispose()
    features.dispose()
    await plugin.dispose()
    await bridge.dispose()
    platform.dispose()
    app.dispose()
  })
  features.start()
  app.workspace.selectSession(sessions[0]!)
  await app.chat.ensureHistory(sessions[0]!)
  // 工作区旁边是应用真实的 overlay 插槽（AppShell 里同样画在工作区之外），插件注册的全局浮层挂在这里，切会话不重挂。
  await act(async () => reactRoot.render(
    h(ApplicationProvider, { application: app },
      h(ShellProvider, { shell },
        h(CoreMessagesProvider, { messages: app.foundation.messages },
          h(TooltipProvider, null,
            h(Workspace, { application: app, features, active: true }),
            h(FeatureSlot, { host: features, kind: 'overlay' })))))))
  await settle()
  if (!chatSummaryVisible(shell.chatSummary.store.getState())) await act(async () => shell.chatSummary.toggle())
  await settle()

  const live = () => opened.filter(stream => stream.signal?.aborted !== true)
  async function push(items: unknown) {
    await vi.waitFor(() => { expect(live().length, '区块要订阅 ftaiComputerUse.watchSessionGrants').toBeGreaterThan(0) })
    await act(async () => { live().at(-1)!.push(items) })
    await settle()
  }
  /** 宿主在 `sessionId` 这个会话打开着的流上推一份列表。 */
  async function pushTo(sessionId: string, items: unknown) {
    const of = () => live().filter(stream => (stream.params as { sessionId?: unknown }).sessionId === sessionId)
    await vi.waitFor(() => { expect(of().length, `区块要订阅 ${sessionId} 的 ftaiComputerUse.watchSessionGrants`).toBeGreaterThan(0) })
    await act(async () => { of().at(-1)!.push(items) })
    await settle()
  }
  async function switchTo(sessionId: string) {
    await act(async () => { app.workspace.selectSession(sessionId) })
    await act(async () => { await app.chat.ensureHistory(sessionId) })
    await settle()
  }
  const card = () => element.querySelector<HTMLElement>('.chat-summary-card')
  const editor = (sessionId = 'local') => element.querySelector<HTMLElement>(`[data-chat-session="${sessionId}"] [data-composer-editor]`)
  return { app, element, push, pushTo, switchTo, card, editor }
}

/** 「来源」卡片里电脑操控的区块（卡片里还有应用自己的区块）。 */
const grantsSection = (card: HTMLElement) =>
  [...card.querySelectorAll('section')].find(block => block.querySelector('h3')?.textContent === TITLE['zh-CN'])

/** 用键盘撤销写着 `name` 的那一行：聚焦它的撤销按钮，回车（原生按钮把回车转成一次点击），宿主答复成功。 */
async function revokeByKeyboard(card: HTMLElement, name: string) {
  const button = await revokeButtonOf(card, name)
  expect(button, `「${name}」这一行要有撤销按钮`).not.toBeNull()
  await keyboardFocus(button!)
  expect(document.activeElement).toBe(button)
  await act(async () => { button!.click() })
  await settle()
  expect(requests('ftaiComputerUse.revokeSessionGrant').at(-1)).toMatchObject({ sessionId: 'local' })
}

describe('用键盘撤销之后焦点的去处', () => {
  it('撤销中间一行：焦点落到下一行的撤销按钮', async () => {
    const f = await workspaceFixture()
    expect(f.editor(), '工作区里有输入框').not.toBeNull()
    await f.push([CALCULATOR, TEXT_EDIT, NOTES])
    expect(f.card(), '「来源」卡片在显示').not.toBeNull()
    await revokeByKeyboard(f.card()!, '文本编辑')
    await f.push([CALCULATOR, NOTES])
    const next = await revokeButtonOf(f.card()!, '备忘录')
    expect(next).not.toBeNull()
    expect(document.activeElement, '焦点要落到下一行（备忘录）的撤销按钮').toBe(next)
  })

  it('撤销最后一行：焦点落到上一行的撤销按钮', async () => {
    const f = await workspaceFixture()
    await f.push([CALCULATOR, TEXT_EDIT, NOTES])
    await revokeByKeyboard(f.card()!, '备忘录')
    await f.push([CALCULATOR, TEXT_EDIT])
    const previous = await revokeButtonOf(f.card()!, '文本编辑')
    expect(previous).not.toBeNull()
    expect(document.activeElement, '下面没有行了，焦点要落到上一行（文本编辑）的撤销按钮').toBe(previous)
  })

  it('只有这一行时撤销：区块消失，焦点回到输入框', async () => {
    const f = await workspaceFixture()
    expect(f.editor(), '工作区里有输入框').not.toBeNull()
    await f.push([CALCULATOR])
    await revokeByKeyboard(f.card()!, '计算器')
    await f.push([])
    expect(f.card()?.textContent ?? '', '区块消失').not.toContain('计算器')
    expect(document.activeElement, '整个区块都没了，焦点要回到这个对话的输入框').toBe(f.editor())
  })

  it('行带 onClick、每行两个按钮（整行一个、撤销一个）时：撤销中间一行，焦点仍落到下一行的撤销按钮', async () => {
    clickableRows.on = true
    const f = await workspaceFixture()
    await f.push([CALCULATOR, TEXT_EDIT, NOTES])
    expect(grantsSection(f.card()!)?.querySelectorAll('button'), '每行两个按钮：行主体与撤销').toHaveLength(6)
    await revokeByKeyboard(f.card()!, '文本编辑')
    await f.push([CALCULATOR, NOTES])
    const next = await revokeButtonOf(f.card()!, '备忘录')
    expect(next).not.toBeNull()
    expect(document.activeElement, '按包名找到下一行（备忘录）的撤销按钮，不是数到第几个按钮').toBe(next)
  })
})

describe('焦点交接的另外三处分支', () => {
  /** 撤销请求挂起，由测试决定什么时候、以什么结果回来。 */
  function holdRevoke() {
    const reply = deferred<unknown>()
    host.request.mockImplementation(method => method === 'ftaiComputerUse.revokeSessionGrant' ? reply.promise : Promise.resolve(null))
    return {
      async succeed() {
        await act(async () => { reply.resolve(null) })
        await settle()
      },
      async fail() {
        await act(async () => { reply.reject(new RustHostError('revoke_failed', 'the revoke record could not be written')) })
        await settle()
      },
    }
  }
  /**
   * 浏览器把禁用控件上的焦点挪回页面（focus fixup）。jsdom 不挪，对禁用的按钮调 blur() 也不生效：借一个临时控件接过
   * 焦点再移除它，焦点就落回页面上。
   */
  async function focusFixup() {
    const sink = document.createElement('div')
    sink.tabIndex = -1
    document.body.append(sink)
    await act(async () => { sink.focus(); sink.remove() })
  }
  /** 插件自己记下的日志（`[computer-use] …`）。 */
  const pluginLogs = (level: 'warn' | 'error') =>
    vi.mocked(logger[level]).mock.calls.filter(call => String(call[0]).startsWith('[computer-use]'))

  it('撤销之后、新列表推来之前用户已经回到输入框：新列表推来时不抢焦点', async () => {
    const f = await workspaceFixture()
    await f.push([CALCULATOR, TEXT_EDIT, NOTES])
    await revokeByKeyboard(f.card()!, '文本编辑')
    await act(async () => { f.editor()!.focus() })
    expect(document.activeElement, '用户把焦点放回输入框').toBe(f.editor())
    await f.push([CALCULATOR, NOTES])
    expect(document.activeElement, '焦点留在用户放的输入框里，不被挪到下一行的撤销按钮').toBe(f.editor())
  })

  it('撤销失败：按钮恢复可点后，焦点还给这一行的撤销按钮', async () => {
    const f = await workspaceFixture()
    const revoke = holdRevoke()
    await f.push([CALCULATOR, TEXT_EDIT])
    await revokeByKeyboard(f.card()!, '文本编辑')
    // 进行中按钮禁用。浏览器可能把禁用控件上的焦点挪回页面，这里照挪走的情形做（挪不走时焦点本来就还在按钮上）。
    expect((await revokeButtonOf(f.card()!, '文本编辑'))?.disabled, '进行中按钮禁用').toBe(true)
    await focusFixup()
    expect(document.activeElement, '焦点已经不在按钮上').toBe(document.body)
    await revoke.fail()
    expect(grantsSection(f.card()!)?.textContent, '失败时这一行保留').toContain('文本编辑')
    const button = await revokeButtonOf(f.card()!, '文本编辑')
    expect(button?.disabled, '失败之后按钮恢复可点').toBe(false)
    expect(document.activeElement, '焦点还给这一行的撤销按钮，可以直接再试').toBe(button)
  })

  it.each(['成功', '失败'] as const)('撤销还没回来时切到别的会话：结果（%s）回来后不动新会话里的焦点，也不报错', async outcome => {
    const f = await workspaceFixture(['local', 'other'])
    const revoke = holdRevoke()
    const errors = vi.spyOn(console, 'error')
    // logger 的桩在用例之间不清空：只看这一条用例里记下的。
    vi.mocked(logger.warn).mockClear()
    vi.mocked(logger.error).mockClear()
    await f.pushTo('local', [CALCULATOR, TEXT_EDIT])
    await revokeByKeyboard(f.card()!, '文本编辑')
    await f.switchTo('other')
    // 新会话里同样允许过文本编辑：旧会话的结果回来时，不能把焦点交给新会话里同名应用的那一行。
    await f.pushTo('other', [CALCULATOR, TEXT_EDIT])
    const focused = document.activeElement
    await (outcome === '成功' ? revoke.succeed() : revoke.fail())
    expect(document.activeElement, '新会话里的焦点原样不动').toBe(focused)
    expect(document.activeElement, '不被交给新会话里文本编辑那一行的撤销按钮').not.toBe(await revokeButtonOf(f.card()!, '文本编辑'))
    expect(errors, '界面没有报错').not.toHaveBeenCalled()
    expect(pluginLogs('error'), '插件没有记错误').toEqual([])
    if (outcome === '成功') {
      expect(f.app.foundation.notices.store.getState().notice?.type, '成功时不弹错误提示').not.toBe('error')
      expect(pluginLogs('warn'), '成功时插件不记警告').toEqual([])
    }
  })

  it('撤销还没回来时切到别的会话，结果是失败：照样弹「撤销失败，请稍后重试」（授权还在，用户要知道）', async () => {
    const f = await workspaceFixture(['local', 'other'])
    const revoke = holdRevoke()
    await f.pushTo('local', [CALCULATOR, TEXT_EDIT])
    await revokeByKeyboard(f.card()!, '文本编辑')
    await f.switchTo('other')
    await f.pushTo('other', [CALCULATOR])
    expect(f.app.foundation.notices.store.getState().notice?.type, '结果回来之前没有错误提示').not.toBe('error')
    await revoke.fail()
    expect(f.app.foundation.notices.store.getState().notice, '旧会话的区块已经卸掉，失败照样提示').toMatchObject({ type: 'error', message: FAILED['zh-CN'] })
  })

  it('同一个区块换成另一个会话 id 时（宿主复用这个组件）：旧会话的撤销不替新会话挑焦点', async () => {
    // 应用的工作区按会话重挂「来源」卡片（Workspace 的 key），区块换会话 id 只在宿主复用组件时出现；这里直接给同一个
    // 区块换 id。新会话的输入框按应用聊天窗格与输入框的页面标记放一个（插件按这两个标记找输入框）。
    const f = await fixture()
    const pane = document.createElement('div')
    pane.dataset.chatPane = ''
    pane.dataset.chatSession = 's2'
    const composer = document.createElement('div')
    composer.dataset.composerEditor = ''
    composer.tabIndex = -1
    pane.append(composer)
    document.body.append(pane)
    const revoke = holdRevoke()
    await f.render('s1')
    await f.push([CALCULATOR, TEXT_EDIT])
    const button = await revokeButtonOf(f.element, '文本编辑')
    expect(button).not.toBeNull()
    await keyboardFocus(button!)
    await act(async () => { button!.click() })
    await settle()
    // 撤销还没回来就换到 s2：s1 的行随之移除，焦点掉到页面上。
    await f.render('s2')
    await f.push([CALCULATOR])
    await revoke.succeed()
    expect(document.activeElement, '旧会话的撤销不把焦点挪进新会话的输入框').not.toBe(composer)
  })
})

describe('远程设备上的会话', () => {
  // 保护性用例：这条由应用整张收起摘要卡保证（Workspace.tsx 的 summaryShown），插件的区块拿不到会话在哪台设备上。
  it('应用整张收起摘要卡，插件注册的区块不渲染；本机的会话照常渲染', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    vi.stubGlobal('CSS', {})
    const fx = applicationFixture(), app = createApplication(fx.services)
    await app.ready
    const model = { providerName: 'p', model: 'm' }
    fx.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: model })
    fx.events.sessions.emit({
      ready: true,
      sessions: [hostSession('local', { model }), hostSession('remote', { model, device: 'server-1' })],
      sideChats: [],
    })
    const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
    registry.register({
      id: 'probe', name: () => 'Probe', description: () => '',
      chatSummary: ({ sessionId }) => h('span', { 'data-probe': sessionId }),
    })
    const element = document.createElement('div')
    document.body.append(element)
    const root = createRoot(element)
    cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
    const render = () => act(async () => root.render(
      h(ApplicationProvider, { application: app },
        h(ShellProvider, { shell },
          h(CoreMessagesProvider, { messages: app.foundation.messages },
            h(TooltipProvider, null, h(Workspace, { application: app, features, active: true })))))))
    features.start()

    app.workspace.selectSession('local')
    await app.chat.ensureHistory('local')
    await render()
    await settle()
    // 摘要卡要处在显示状态：窄屏时点开一次
    if (!chatSummaryVisible(shell.chatSummary.store.getState())) await act(async () => shell.chatSummary.toggle())
    await settle()
    expect(element.querySelector('[data-probe="local"]'), '本机会话的摘要卡里有插件的区块').not.toBeNull()

    await act(async () => { app.workspace.selectSession('remote') })
    await settle()
    expect(element.querySelector('[data-probe]'), '远程设备上的会话不渲染插件的区块').toBeNull()
  })
})
