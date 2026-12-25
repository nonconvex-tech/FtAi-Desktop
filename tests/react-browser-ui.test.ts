// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { BrowserAddress, type BrowserAddressHandle } from '@/components/react/panels/BrowserAddress'
import { SettingsBreadcrumbs } from '@/components/react/settings/SettingsBreadcrumbs'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { ShellProvider } from '@/composables/react/useShell'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import { createShell } from '@/stores/react/shell'
import { browserSettingsFixture } from './helpers/react-browser-settings'
import { deferred } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); document.body.replaceChildren(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = browserSettingsFixture(), app = createApplication(f.services); await app.ready; await app.foundation.preferences.setLocale('zh-CN')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  const el = document.createElement('div'); document.body.append(el); const root = createRoot(el)
  async function render(child: ReactNode) { await act(async () => root.render(h(StrictMode, null, h(ApplicationProvider, { application: app }, h(CoreMessagesProvider, { messages: app.foundation.messages }, h(ShellProvider, { shell }, h(TooltipProvider, null, child))))))) }
  clean.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose() })
  return { ...f, app, shell, render, el }
}
const input = async (n: HTMLInputElement, value: string, inputType = 'insertText') => act(async () => { n.value = value; n.setSelectionRange(value.length, value.length); n.dispatchEvent(new InputEvent('input', { bubbles: true, inputType })) })
const key = async (n: Element, key: string) => act(async () => { n.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
it('地址栏 StrictMode 后仍可聚焦，鼠标悬停不改选择，方向键循环回填，Escape逐级退出', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, navigate = vi.fn()
  f.guest.searchVisits.mockResolvedValue({ queries: ['hello world'], urls: [] } as never)
  await f.render(h(BrowserAddress, { id: 'browser:test', url: 'about:blank', visible: true, tabs: () => [], handle, navigate, switchTab() {}, focusPage() {} }))
  await act(async () => handle.current!.focus(false)); expect(document.activeElement).toBe(f.el.querySelector('input'))
  const field = f.el.querySelector('input')!; await input(field, 'hel'); expect(field.getAttribute('aria-expanded')).toBe('true')
  const first = field.getAttribute('aria-activedescendant'); await key(field, 'ArrowDown'); expect(field.value).toBe('hello world'); const selected = field.getAttribute('aria-activedescendant'); expect(selected).not.toBe(first)
  const row = document.querySelector('[data-suggestion-index="0"]')!; row.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })); expect(field.getAttribute('aria-activedescendant')).toBe(selected)
  await key(field, 'Escape'); expect(field.value).toBe('hel'); expect(field.getAttribute('aria-expanded')).toBe('true'); await key(field, 'Escape'); expect(field.getAttribute('aria-expanded')).toBe('false'); expect(navigate).not.toHaveBeenCalled()
})
it('地址补全只选后缀，删除与粘贴不补全；组合确认 Enter 不导航', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, navigate = vi.fn()
  f.guest.searchVisits.mockResolvedValue({ queries: [], urls: [{ url: 'https://example.com/', title: 'Example', visitCount: 30, typedCount: 20, lastVisitMs: Date.now(), frecency: 10000 }] } as never)
  await f.render(h(BrowserAddress, { id: 'browser:test', url: 'about:blank', visible: true, tabs: () => [], handle, navigate, switchTab() {}, focusPage() {} }))
  await act(async () => handle.current!.focus(false)); const field = f.el.querySelector('input')!; await input(field, 'exa'); expect(field.value).toBe('example.com/'); expect(field.selectionStart).toBe(3)
  await key(field, 'Backspace'); expect(field.value).toBe('exa'); await input(field, 'exam', 'insertFromPaste'); expect(field.value).toBe('exam')
  await act(async () => { field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })) }); expect(navigate).not.toHaveBeenCalled()
})
it('隐藏关闭候选与旧请求，原完整URL失焦后回紧凑地址', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, wait = deferred<any>(), props = { id: 'browser:test', url: 'https://example.com/path', tabs: () => [], handle, navigate() {}, switchTab() {}, focusPage() {} }
  f.guest.searchVisits.mockReturnValue(wait.promise)
  await f.render(h(BrowserAddress, { ...props, visible: true })); await act(async () => handle.current!.focus()); const field = f.el.querySelector('input')!; expect(field.value).toBe(props.url); await input(field, 'find')
  await f.render(h(BrowserAddress, { ...props, visible: false })); await act(async () => wait.resolve({ queries: ['find'], urls: [] })); expect(document.querySelector('[data-browser-suggestions]')).toBeNull(); expect(field.value).toBe('example.com')
})
it('面包屑说得出浏览器的子视图', async () => {
  const f = await fixture(), { t } = f.app.foundation.messages; f.shell.openSettings('browserData'); await f.render(h(SettingsBreadcrumbs, { label: 'parent' }))
  for (const [detail, key] of [['history', 'settings.browserData.history.title'], ['permissions', 'settings.browserData.sitePermissions.label'], ['chrome', 'settings.browserExtension.chrome']]) { await act(async () => f.shell.setSettingsDetail(detail!)); expect(f.el.textContent).toContain(t(key!)) }
})
