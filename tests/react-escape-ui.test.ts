// @vitest-environment jsdom
import { act, createElement as h, StrictMode, useState, type ReactNode } from 'react'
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
import { Dialog, DialogTrigger, DialogContent, Popover, PopoverTrigger, PopoverContent, TooltipProvider, Tooltip } from '../packages/design-system/src/index.ts'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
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
/** 一开始就开着的提示，关掉后保持关闭（等同旧的 defaultOpen）。 */
function OpenTooltip({ content, label }: { content: string; label: string }) {
  const [open, setOpen] = useState(true)
  return h(Tooltip, { content, open, onOpenChange: setOpen }, h('button', { type: 'button' }, label))
}
async function escape(target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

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

it('真实 tooltip 收起不吞停止键，也不覆盖输入框的 preventDefault', async () => {
  const f = await fixture()
  const hint = () => h(OpenTooltip, { content: 'hint', label: 'trigger' })
  await f.render(hint()); expect(document.querySelector('[role=tooltip]')).not.toBeNull()
  await escape(); expect(f.armed()).toBe(true); expect(f.stop).not.toHaveBeenCalled()
  await escape(); expect(f.stop).toHaveBeenCalledTimes(1)
  await f.render(null); await f.render(h('div', null, hint(), h('input', { onKeyDown: event => event.preventDefault() })))
  await escape(f.element.querySelector('input')!); expect(f.armed()).toBe(false); expect(f.stop).toHaveBeenCalledTimes(1)
})

it('弹窗按钮上的 tooltip 收起时，下层在同次 Esc 就接管关闭', async () => {
  const f = await fixture(), changed = vi.fn()
  await f.render(h(Dialog, { defaultOpen: true, onOpenChange: changed }, h(DialogTrigger, null, 'trigger'), h(DialogContent, { title: 'dialog', 'aria-describedby': undefined },
    h(OpenTooltip, { content: 'button hint', label: 'button' }))))
  expect(document.querySelector('[role=tooltip]')).not.toBeNull()
  await escape(document.activeElement!); expect(changed).toHaveBeenCalledWith(false); expect(f.armed()).toBe(false); expect(f.stop).not.toHaveBeenCalled()
})

it('嵌套弹窗只关闭最上层，还焦点后外层仍占用下一次 Esc', async () => {
  const f = await fixture(), outer = vi.fn(), inner = vi.fn()
  function Nested() {
    const [open, setOpen] = useState(true)
    return h(Dialog, { defaultOpen: true, onOpenChange: outer }, h(DialogTrigger, null, 'outer trigger'), h(DialogContent, { title: 'outer', 'aria-describedby': undefined },
      h(Popover, { open, onOpenChange: next => { inner(next); setOpen(next) } }, h(PopoverTrigger, null, 'inner trigger'), h(PopoverContent, null, 'inner'))))
  }
  await f.render(h(Nested)); await escape(document.activeElement!)
  expect(inner).toHaveBeenCalledWith(false); expect(outer).not.toHaveBeenCalled(); expect(f.armed()).toBe(false)
  await escape(document.activeElement!); expect(outer).toHaveBeenCalledWith(false); expect(f.stop).not.toHaveBeenCalled()
})
