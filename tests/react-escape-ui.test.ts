// @vitest-environment jsdom
import { act, createElement as h, StrictMode, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { useEscapeStop } from '@/composables/react/useEscapeStop'
import { useConversationQuote } from '@/composables/react/useConversationQuote'
import { SourceText } from '@/components/react/panels/SourceText'
import { ContentDialog } from '@/components/react/chat/ContentDialog'
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from '@/components/react/ui/Dialog'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/react/ui/Popover'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/react/ui/DropdownMenu'
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from '@/components/react/ui/ContextMenu'
import { HoverCard, HoverCardTrigger, HoverCardContent } from '@/components/react/ui/HoverCard'
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from '@/components/react/ui/Tooltip'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const pluginUI = vi.hoisted(() => ({ seen: vi.fn(async () => false), save: vi.fn(async () => {}), openSettings: vi.fn(() => true), openView: vi.fn(() => true), openPermission: vi.fn(async () => {}), startChat: vi.fn(() => true) }))
// 只替换插件的身份、偏好与宿主端口；弹窗和聊天停止仍使用真正的应用组件与事件路径。
// SDK 的声明入口只在插件构建时改写到应用；跨包源码测试按真实解析路径提供最小界面端口。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => ({
  ...await import('@/components/react/ui/Dialog'),
  ...await import('@/components/react/ui/DropdownMenu'),
  ...await import('@/components/react/ui/Button'),
  ...await import('@/components/react/ui/Input'),
  ...await import('@/components/react/ui/Switch'),
  ...await import('@/components/react/ui/FeaturePage'),
  ...await import('@/components/react/settings/SettingsPage'),
  ...await import('@/components/react/settings/SettingsGroup'),
  ...await import('@/components/react/settings/SettingsRow'),
  useMessages: () => ({ t: (key: string) => key, n: String, d: String }),
  preferences: () => ({ get: pluginUI.seen, set: pluginUI.save }),
  createLogger: () => ({ warn: vi.fn() }),
  useFeatureActions: () => ({ openSettings: pluginUI.openSettings, openView: pluginUI.openView }),
  useShellNotice: () => ({ showNotice: vi.fn() }),
}))
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({
  useInternalFeatureMark: () => false,
  useFeatureViewActive: () => false,
  useAccount: () => ({ user: { id: 'f55', activeCompanyId: 'unit' }, internal: true }),
  InternalUserMark: () => null,
  openFullDiskAccessSettings: pluginUI.openPermission,
  chooseDirectory: vi.fn(),
  useStartChat: () => pluginUI.startChat,
}))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); window.getSelection()?.removeAllRanges(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), application = createApplication(f.services)
  await application.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  application.workspace.selectSession('a')
  await application.chat.ensureHistory('a'); await application.chat.ensureHistory('b')
  const running = (id: string, value: boolean) => act(async () => application.chat.store.setState(state => ({ sessions: new Map(state.sessions).set(id, { ...state.sessions.get(id)!, running: value }) })))
  await running('a', true); await running('b', true)
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application), shell = createShell(application, features, async () => {})
  const stop = vi.spyOn(application.sending, 'stop').mockReturnValue(true)
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  function Probe({ id, keyboard }: { id: string; keyboard: boolean }) { const armed = useEscapeStop(application, id, keyboard); return h('output', { 'data-probe': id }, String(armed)) }
  const render = (child?: ReactNode, id = 'a', keyboard = true) => act(async () => root.render(h(StrictMode, null,
    h(ApplicationProvider, { application }, h(CoreMessagesProvider, { messages: application.foundation.messages }, h(ShellProvider, { shell }, h(TooltipProvider, null, h(Probe, { id, keyboard }), child)))))))
  await render()
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); application.dispose() })
  return { ...f, application, shell, render, running, stop, element, armed: () => element.querySelector('output')?.textContent === 'true' }
}
async function escape(target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

it('真实配对弹窗的 Esc 只把当前请求放到稍后处理（不拒绝），关闭后才重新接管聊天停止', async () => {
  const f = await fixture()
  const { createRemoteControl } = await import('../packages/plugins/remote-control/src/client/react/runtime')
  const { createPairingDialog } = await import('../packages/plugins/remote-control/src/client/react/PairingDialog')
  const respondPairing = vi.fn(async () => 'rejected' as const)
  const runtime = createRemoteControl(() => {}, vi.fn())
  runtime.setIdentity(JSON.stringify(['f55', 'unit']))
  runtime.setPreference('request', true, async () => {})
  await act(async () => runtime.bind({
    watch(handler) {
      handler({ allowed: true, connection: 'connected', serverId: 'f55', permissionMode: 'request', drivenSessionIds: [], trustedDevices: [],
        pairingRequests: [{ requestId: 'pair-f55', deviceName: 'test phone', expiresAt: Date.now() + 60000 }] })
      return () => {}
    }, respondPairing, revokeDevice: async () => {}, setPermissionMode: async () => {}, refreshAccess: async () => {}, entryCode: async () => '',
  }))
  cleanups.push(async () => { await act(async () => runtime.dispose()) })
  const Pairing = createPairingDialog(runtime, {} as never)
  await f.render(h(Pairing))
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await escape()
  expect(respondPairing).not.toHaveBeenCalled()
  expect(runtime.getSnapshot().deferredPairings).toBe(1)
  expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
  await escape(); expect(f.armed()).toBe(true)
  await escape(); expect(f.stop).toHaveBeenCalledExactlyOnceWith('a')
})

it('连续两次确认、超时、长按、IME、流结束和失焦均按所属会话复位', async () => {
  const f = await fixture(); vi.useFakeTimers()
  await escape(document.body, { isComposing: true }); await escape(document.body, { keyCode: 229 }); await escape(document.body, { repeat: true })
  expect(f.armed()).toBe(false)
  expect((await escape()).defaultPrevented).toBe(true); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled()
  await escape(document.body, { repeat: true }); expect(f.stop).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTime(1500)); expect(f.armed()).toBe(false)
  await escape(); expect(f.stop).not.toHaveBeenCalled(); await escape(); expect(f.stop).toHaveBeenLastCalledWith('a'); expect(f.armed()).toBe(false)
  await escape(); await act(async () => window.dispatchEvent(new Event('blur'))); expect(f.armed()).toBe(false)
  await escape(); await f.running('a', false); expect(f.armed()).toBe(false)
  await f.running('a', true); await escape(); expect(f.stop).toHaveBeenCalledTimes(1)
  await f.render(undefined, 'b'); expect(f.armed()).toBe(false)
  await act(async () => f.application.workspace.selectSession('b'))
  await escape(); await escape(); expect(f.stop).toHaveBeenLastCalledWith('b')
})

it('局部 preventDefault、设置页、不可见会话和键盘焦点均不能武装停止', async () => {
  const f = await fixture()
  await f.render(h('input', { onKeyDown: event => event.preventDefault() }))
  await escape(f.element.querySelector('input')!); expect(f.armed()).toBe(false)
  await escape(); expect(f.armed()).toBe(true)
  await act(async () => f.shell.openSettings()); expect(f.armed()).toBe(false)
  await escape(); await escape(); expect(f.stop).not.toHaveBeenCalled()
  await act(async () => f.shell.closeSettings()); await f.render(undefined, 'a', false)
  await escape(); expect(f.armed()).toBe(false)
  await f.render(); await act(async () => f.application.workspace.selectSession('b'))
  await escape(); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
})

it.each(['dialog', 'popover', 'dropdown', 'context', 'hover'] as const)('%s 用真实 Content 关闭，不能把同次按键或上次待确认带给停止', async kind => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = await fixture(); await escape(); expect(f.armed()).toBe(true)
  const changed = vi.fn()
  function Layer() {
    const [open, setOpen] = useState(true), update = (next: boolean) => { changed(next); setOpen(next) }
    if (kind === 'dialog') return h(Dialog, { open, onOpenChange: update }, h(DialogTrigger, null, 'trigger'), h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'dialog')))
    if (kind === 'popover') return h(Popover, { open, onOpenChange: update }, h(PopoverTrigger, null, 'trigger'), h(PopoverContent, null, 'popover'))
    if (kind === 'dropdown') return h(DropdownMenu, { open, onOpenChange: update }, h(DropdownMenuTrigger, null, 'trigger'), h(DropdownMenuContent, null, h(DropdownMenuItem, null, 'item')))
    if (kind === 'hover') return h(HoverCard, { open, onOpenChange: update }, h(HoverCardTrigger, null, 'trigger'), h(HoverCardContent, null, 'hover'))
    return h(ContextMenu, { onOpenChange: update }, h(ContextMenuTrigger, null, 'context trigger'), h(ContextMenuContent, null, h(ContextMenuItem, null, 'item')))
  }
  await f.render(h(Layer))
  if (kind === 'context') await act(async () => {f.element.querySelector('[data-state]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));await new Promise(requestAnimationFrame)})
  expect(document.querySelector('[data-react-escape-layer][data-state=open]')).not.toBeNull()
  expect(consoleError.mock.calls.flat().map(String).join('\n')).not.toMatch(/Function components cannot be given refs/)
  await escape(document.activeElement!); expect(changed).toHaveBeenCalledWith(false); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
  await escape(); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled(); await escape(); expect(f.stop).toHaveBeenCalledTimes(1)
})

it('真实 tooltip 收起不吞停止键，也不覆盖输入框的 preventDefault', async () => {
  const f = await fixture()
  const hint = () => h(Tooltip, { defaultOpen: true }, h(TooltipTrigger, null, 'trigger'), h(TooltipContent, null, 'hint'))
  await f.render(hint()); expect(document.querySelector('[role=tooltip]')).not.toBeNull()
  await escape(); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled()
  await escape(); expect(f.stop).toHaveBeenCalledTimes(1)
  await f.render(null); await f.render(h('div', null, hint(), h('input', { onKeyDown: event => event.preventDefault() })))
  await escape(f.element.querySelector('input')!); expect(f.armed()).toBe(false); expect(f.stop).toHaveBeenCalledTimes(1)
})

it('弹窗内容门户到 body 后自己退出拖窗才能点；遮罩不退出，弹窗打开时窗口仍能拖', async () => {
  const f = await fixture()
  await f.render(h(Dialog, { defaultOpen: true }, h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'dialog'))))
  expect(document.querySelector('[role=dialog]')!.classList).toContain('window-no-drag-clip')
  expect(document.querySelector('.fixed.inset-0')!.className).not.toContain('no-drag')
})

it('弹窗按钮上的 tooltip 收起时，下层在同次 Esc 就接管关闭', async () => {
  const f = await fixture(), changed = vi.fn()
  await f.render(h(Dialog, { defaultOpen: true, onOpenChange: changed }, h(DialogTrigger, null, 'trigger'), h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'dialog'),
    h(Tooltip, { defaultOpen: true }, h(TooltipTrigger, null, 'button'), h(TooltipContent, null, 'button hint')))))
  expect(document.querySelector('[role=tooltip]')).not.toBeNull()
  await escape(document.activeElement!); expect(changed).toHaveBeenCalledWith(false); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
})

it('嵌套弹窗只关闭最上层，还焦点后外层仍占用下一次 Esc', async () => {
  const f = await fixture(), outer = vi.fn(), inner = vi.fn()
  function Nested() {
    const [open, setOpen] = useState(true)
    return h(Dialog, { defaultOpen: true, onOpenChange: outer }, h(DialogTrigger, null, 'outer trigger'), h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'outer'),
      h(Popover, { open, onOpenChange: next => { inner(next); setOpen(next) } }, h(PopoverTrigger, null, 'inner trigger'), h(PopoverContent, null, 'inner'))))
  }
  await f.render(h(Nested)); await escape(document.activeElement!)
  expect(inner).toHaveBeenCalledWith(false); expect(outer).not.toHaveBeenCalled(); expect(f.armed()).toBe(false)
  await escape(document.activeElement!); expect(outer).toHaveBeenCalledWith(false); expect(f.stop).not.toHaveBeenCalled()
})

it.each(['p', 'code'])('消息 %s 正文的可见选区先消费 Esc，keyup 不复活浮标，下一次才武装停止', async tag => {
  const f = await fixture(), box = { x: 10, y: 10, left: 10, top: 10, right: 500, bottom: 500, width: 490, height: 490, toJSON() {} }
  vi.stubGlobal('CSS', {})
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box)
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList)
  vi.spyOn(Range.prototype, 'cloneRange').mockImplementation(function (this: Range) { return this })
  const descriptors = ['getClientRects', 'getBoundingClientRect'].map(key => [key, Object.getOwnPropertyDescriptor(Range.prototype, key)] as const)
  cleanups.push(async () => { for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(Range.prototype, key, descriptor); else Reflect.deleteProperty(Range.prototype, key) } })
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [box] })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => box })
  function Quote() {
    const host = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null), menu = useRef<HTMLDivElement>(null)
    const quote = useConversationQuote(host, column, menu, f.application.workspace, 'a')
    return h('div', { ref: host }, h('div', { ref: column }, h(tag, { 'data-quote-message-id': 'answer', 'data-quote-message-role': 'assistant', 'data-quote-segment-id': 'segment' }, 'quote text')),
      quote.capture ? h('div', { ref: menu, 'data-chat-quote-menu': '', style: { visibility: quote.position ? 'visible' : 'hidden' } }, 'quote') : null)
  }
  await f.render(h(Quote))
  const node = f.element.querySelector(tag)!, range = document.createRange(); range.selectNodeContents(node)
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range)
  await act(async () => node.dispatchEvent(new Event('pointerup', { bubbles: true })))
  expect(f.element.querySelector<HTMLElement>('[data-chat-quote-menu]')?.style.visibility).toBe('visible')
  await escape(); expect(f.element.querySelector('[data-chat-quote-menu]')).toBeNull(); expect(f.armed()).toBe(false)
  await act(async () => node.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })))
  expect(f.element.querySelector('[data-chat-quote-menu]')).toBeNull()
  await escape(); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled()
})

it('文件选区浮标与行内评论关闭时消费 Esc，IME 不关闭且隐藏后不残留监听', async () => {
  const f = await fixture()
  await f.render(h(SourceText, { path: '/proof.ts', text: 'source quote', ownerId: 'a', visible: true }))
  const code = f.element.querySelector('[data-source-code]')!, range = document.createRange(); range.selectNodeContents(code)
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => ({ left: 100, top: 100 }) })
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range)
  await act(async () => code.dispatchEvent(new Event('pointerup', { bubbles: true })))
  expect(document.querySelector('[role=toolbar]')).not.toBeNull()
  await escape(document.body, { isComposing: true }); expect(document.querySelector('[role=toolbar]')).not.toBeNull()
  await escape(); expect(document.querySelector('[role=toolbar]')).toBeNull(); expect(f.armed()).toBe(false)
  await act(async () => code.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role=toolbar]')).toBeNull()
  // 评论只从选区浮标进入：重新选中后点「评论」打开新建卡（着色结果到达后旧 range 已随子节点替换而折叠）
  const again = document.createRange(); again.selectNodeContents(code)
  Object.defineProperty(again, 'getBoundingClientRect', { value: () => ({ left: 100, top: 100 }) })
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(again)
  await act(async () => code.dispatchEvent(new Event('pointerup', { bubbles: true })))
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role=toolbar] button')].find(n => n.textContent === f.application.foundation.messages.t('sidePanel.file.commentSelection'))!.click())
  await escape(f.element.querySelector('textarea')!); expect(f.element.querySelector('textarea')).toBeNull(); expect(f.armed()).toBe(false)
  await f.render(h(SourceText, { path: '/proof.ts', text: 'source quote', ownerId: 'a', visible: false }))
  await escape(); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled()
})

it('内容预览中的文件浮标先关闭，keyup 不复活，再按只关闭预览', async () => {
  const f = await fixture()
  f.services.content.files.read.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, text: 'preview quote', base64: null, mimeType: 'text/plain', tooLarge: false, sizeBytes: 13 })
  await f.render(h(ContentDialog))
  await act(async () => f.application.content.previewFile('/proof.txt', 'a'))
  const pre = document.querySelector('pre')!, range = document.createRange(); range.selectNodeContents(pre)
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => ({ left: 10, top: 10 }) })
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range)
  await act(async () => pre.dispatchEvent(new Event('pointerup', { bubbles: true })))
  expect(document.querySelector('[data-file-quote-menu]')).not.toBeNull()
  await escape(pre); expect(document.querySelector('[data-file-quote-menu]')).toBeNull(); expect(document.querySelector('[role=dialog]')).not.toBeNull(); expect(f.armed()).toBe(false)
  await act(async () => pre.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[data-file-quote-menu]')).toBeNull()
  await escape(pre); expect(f.application.content.store.getState().preview).toBeNull(); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
})

it('十轮获得/退出键盘焦点后监听逐项撤销，旧待确认不带入下一轮', async () => {
  const f = await fixture(), add = vi.spyOn(window, 'addEventListener'), remove = vi.spyOn(window, 'removeEventListener')
  for (let round = 0; round < 10; round++) {
    await f.render(undefined, 'a', false); await f.render()
    expect(f.armed()).toBe(false); await escape(); expect(f.armed()).toBe(true)
  }
  await f.render(undefined, 'a', false)
  const keys = add.mock.calls.filter(call => call[0] === 'keydown')
  expect(keys).toHaveLength(20)
  for (const [name, listener, capture] of keys) expect(remove.mock.calls.some(call => call[0] === name && call[1] === listener && call[2] === capture)).toBe(true)
  await escape(); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
})
