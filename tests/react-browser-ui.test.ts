// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { BrowserDownloads } from '@/components/react/panels/BrowserDownloads'
import { BrowserContent } from '@/components/react/panels/BrowserContent'
import { workbenchFixture } from './helpers/react-workbench'
import { BrowserAddress, type BrowserAddressHandle } from '@/components/react/panels/BrowserAddress'
import { BrowserSettings } from '@/components/react/settings/BrowserSettings'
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
import { deferred, hostSession } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); document.body.replaceChildren(); vi.unstubAllGlobals() })
async function fixture(withWorkbench = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = browserSettingsFixture(), app = createApplication({ ...f.services, ...(withWorkbench ? { workbench: workbenchFixture().workbench } : {}) }); await app.ready; await app.foundation.preferences.setLocale('zh-CN')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  const el = document.createElement('div'); document.body.append(el); const root = createRoot(el)
  async function render(child: ReactNode) { await act(async () => root.render(h(StrictMode, null, h(ApplicationProvider, { application: app }, h(CoreMessagesProvider, { messages: app.foundation.messages }, h(ShellProvider, { shell }, h(TooltipProvider, null, child))))))) }
  clean.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose() })
  return { ...f, app, shell, render, el }
}
const click = async (n: Element) => act(async () => { n.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
const input = async (n: HTMLInputElement, value: string, inputType = 'insertText') => act(async () => { n.value = value; n.setSelectionRange(value.length, value.length); n.dispatchEvent(new InputEvent('input', { bubbles: true, inputType })) })
const key = async (n: Element, key: string) => act(async () => { n.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
it('地址栏 StrictMode 后仍可聚焦，鼠标悬停不改选择，方向键循环回填，Escape逐级退出', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, navigate = vi.fn()
  f.guest.searchVisits.mockResolvedValue({ queries: ['hello world'], urls: [] } as never)
  await f.render(h(BrowserAddress, { id: 'browser:test', url: 'about:blank', visible: true, tabs: [], handle, navigate, switchTab() {}, focusPage() {} }))
  await act(async () => handle.current!.focus(false)); expect(document.activeElement).toBe(f.el.querySelector('input'))
  const field = f.el.querySelector('input')!; await input(field, 'hel'); expect(field.getAttribute('aria-expanded')).toBe('true')
  const first = field.getAttribute('aria-activedescendant'); await key(field, 'ArrowDown'); expect(field.value).toBe('hello world'); const selected = field.getAttribute('aria-activedescendant'); expect(selected).not.toBe(first)
  const row = document.querySelector('[data-suggestion-index="0"]')!; row.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })); expect(field.getAttribute('aria-activedescendant')).toBe(selected)
  await key(field, 'Escape'); expect(field.value).toBe('hel'); expect(field.getAttribute('aria-expanded')).toBe('true'); await key(field, 'Escape'); expect(field.getAttribute('aria-expanded')).toBe('false'); expect(navigate).not.toHaveBeenCalled()
})
it('地址补全只选后缀，删除与粘贴不补全；组合确认 Enter 不导航', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, navigate = vi.fn()
  f.guest.searchVisits.mockResolvedValue({ queries: [], urls: [{ url: 'https://example.com/', title: 'Example', visitCount: 30, typedCount: 20, lastVisitMs: Date.now(), frecency: 10000 }] } as never)
  await f.render(h(BrowserAddress, { id: 'browser:test', url: 'about:blank', visible: true, tabs: [], handle, navigate, switchTab() {}, focusPage() {} }))
  await act(async () => handle.current!.focus(false)); const field = f.el.querySelector('input')!; await input(field, 'exa'); expect(field.value).toBe('example.com/'); expect(field.selectionStart).toBe(3)
  await key(field, 'Backspace'); expect(field.value).toBe('exa'); await input(field, 'exam', 'insertFromPaste'); expect(field.value).toBe('exam')
  await act(async () => { field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })) }); expect(navigate).not.toHaveBeenCalled()
})
it('隐藏关闭候选与旧请求，原完整URL失焦后回紧凑地址', async () => {
  const f = await fixture(), handle = { current: null as BrowserAddressHandle | null }, wait = deferred<any>(), props = { id: 'browser:test', url: 'https://example.com/path', tabs: [], handle, navigate() {}, switchTab() {}, focusPage() {} }
  f.guest.searchVisits.mockReturnValue(wait.promise)
  await f.render(h(BrowserAddress, { ...props, visible: true })); await act(async () => handle.current!.focus()); const field = f.el.querySelector('input')!; expect(field.value).toBe(props.url); await input(field, 'find')
  await f.render(h(BrowserAddress, { ...props, visible: false })); await act(async () => wait.resolve({ queries: ['find'], urls: [] })); expect(document.querySelector('[data-browser-suggestions]')).toBeNull(); expect(field.value).toBe('example.com')
})
it('浏览器设置详情按原分组替换，退出详情撤资源，语言即时切换', async () => {
  const f = await fixture(); f.shell.openSettings('browserData'); await f.render(h(BrowserSettings))
  expect(f.el.querySelectorAll('.settings-card')).toHaveLength(5)
  await act(async () => f.shell.setSettingsDetail('permissions')); expect(f.el.textContent).toContain('始终允许'); expect(f.el.textContent).not.toContain('默认搜索引擎')
  await act(async () => f.app.foundation.preferences.setLocale('en-US')); expect(document.documentElement.lang).toBe('en-US'); expect(f.el.textContent).toContain('No always-allowed sites')
  await act(async () => f.shell.openSettings('browserData')); expect(f.shell.store.getState().settingsDetail).toBeNull()
})
it('Chrome 详情只保一个订阅，离页撤销焦点，不读取用户标签', async () => {
  const f = await fixture(); f.chrome.status.mockResolvedValue({ ok: true, data: { state: 'connected', channel: 'dev', nativeHost: { state: 'ready' }, extensionInstalled: true, browser: { instanceId: 'proof', name: 'Chrome', version: '156', extensionVersion: '1.0.0' } } } as never); f.shell.openSettings('browserData'); await f.render(h(BrowserSettings)); expect(f.status.handlers.size).toBe(1); expect(f.focus.handlers.size).toBe(1)
  const manage = [...f.el.querySelectorAll('section')].find(section => section.querySelector('h3')?.textContent === 'Chrome 扩展')!.querySelector('button')!; await click(manage); expect(f.shell.store.getState().settingsDetail).toBe('chrome'); expect(f.el.textContent).toContain('156'); expect(f.el.textContent).toContain('移除扩展');
  await f.render(null); expect(f.status.handlers.size).toBe(0); expect(f.focus.handlers.size).toBe(0); expect(f.chrome.groupList).not.toHaveBeenCalled()
})

// 开不开放跟随能力键 `@ftai/browser-extension` 的远程可用性：推一份不可用的快照
it('远程开关关闭时浏览器页没有 Chrome 部分，也不订阅扩展状态', async () => {
  const f = await fixture(); await act(async () => f.availability.emit({ '@ftai/browser-extension': { available: false, internalOnly: false } })); f.shell.openSettings('browserData'); await f.render(h(BrowserSettings))
  expect(f.el.querySelectorAll('.settings-card')).toHaveLength(4); expect(f.el.textContent).not.toContain('Chrome 扩展'); expect(f.status.handlers.size).toBe(0)
  // 历史位置恢复到 chrome 详情时退回主页，不留下没读存储的半成品页面。
  await act(async () => f.shell.setSettingsDetail('chrome')); expect(f.el.textContent).toContain('默认搜索引擎'); expect(f.settings.storage.getOrCreateDefault).toHaveBeenCalled()
})

it('面包屑说得出浏览器的子视图', async () => {
  const f = await fixture(), { t } = f.app.foundation.messages; f.shell.openSettings('browserData'); await f.render(h(SettingsBreadcrumbs, { label: 'parent' }))
  for (const [detail, key] of [['history', 'settings.browserData.history.title'], ['permissions', 'settings.browserData.sitePermissions.label'], ['chrome', 'settings.browserExtension.chrome']]) { await act(async () => f.shell.setSettingsDetail(detail!)); expect(f.el.textContent).toContain(t(key!)) }
})

it('空白页工具使用真实双语键和当前面板位置，审阅与文件只在右栏提供', async () => {
  const f = await fixture(true); await act(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/repo' })], sideChats: [] }); f.app.workspace.selectSession('a'); f.shell.panels.openBrowser('bottom') })
  // 审阅与文件只声明右栏，底部面板的新标签页里没有这两张卡片
  const bottomId = f.shell.panels.current().bottomActive!; await f.render(h(BrowserContent, { id: bottomId, visible: true }))
  expect(f.el.querySelector('[data-browser-new-tab-page]')!.textContent).not.toContain('文件')
  await act(async () => { f.shell.panels.openBrowser('side') }); const id = f.shell.panels.current().sideActive!; await f.render(h(BrowserContent, { id, visible: true })); const page = f.el.querySelector('[data-browser-new-tab-page]')!
  expect(page.textContent).toContain('审阅'); expect(page.textContent).toContain('文件'); expect(page.textContent).not.toContain('sidePanel.'); const button = [...page.querySelectorAll('button')].find(button => button.textContent?.startsWith('文件'))!; await click(button); expect(f.shell.panels.find(id)).toBeUndefined(); expect(f.shell.panels.current().side.find(tab => tab.kind === 'file')).toBeDefined()
})

it('网页恢复中显示恢复层，整页截图撑大期间收起工具栏与进度条', async () => {
  const f = await fixture(true); await act(async () => { f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/repo' })], sideChats: [] }); f.app.workspace.selectSession('a'); f.shell.panels.openBrowser('side') })
  const id = f.shell.panels.current().sideActive!, runtime = f.app.browserRuntime
  const patch = async (changes: object) => act(async () => { runtime.store.setState(state => ({ tabs: new Map(state.tabs).set(id, { ...state.tabs.get(id)!, url: 'https://example.com/', ...changes }) })) })
  await patch({}); await f.render(h(BrowserContent, { id, visible: true }))
  const toolbar = f.el.querySelector<HTMLElement>('form.page-toolbar')!; expect(toolbar.dataset.size).toBe('panel'); expect(toolbar.querySelector('.page-toolbar-actions [aria-label="下载"]')).not.toBeNull()
  await patch({ recovering: true, loading: true, failure: { code: 'renderer', description: 'renderer_process_gone' } })
  expect(f.el.querySelector('[data-browser-recovering]')?.textContent).toContain('正在恢复网页'); expect(f.el.querySelector('[data-browser-failure]')).toBeNull(); expect(f.el.querySelector('[data-browser-loading-bar]')).not.toBeNull()
  await patch({ recovering: false, failure: undefined, captureSurface: { width: 800, height: 600 } })
  expect(toolbar.style.display).toBe('none'); expect(f.el.querySelector('[data-browser-loading-bar]')).toBeNull()
})

it('下载右键菜单按序分组：主操作，复制两项，移除', async () => {
  const f = await fixture(); await act(async () => f.downloads.emit({ type: 'snapshot', download: { downloadId: '11111111-1111-4111-8111-111111111111', guestWebContentsId: 1, filename: 'proof.txt', origin: 'http://localhost:9375', mimeType: 'text/plain', receivedBytes: 18, totalBytes: 18, createdAtMs: 1, updatedAtMs: 2, completedAtMs: 2, status: 'completed', canResume: false, canCopyLink: true, errorCode: null } })); await f.render(h(BrowserDownloads, { id: 'browser:test', visible: true })); await click(f.el.querySelector('[aria-label="下载"]')!)
  const row = document.querySelector('[role="dialog"] [tabindex="0"][data-state]')!; await act(async () => {row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));await new Promise(requestAnimationFrame)})
  const menu = document.querySelector('[role="menu"]')!, entries = [...menu.children].map(node => node.getAttribute('role') === 'separator' ? '|' : node.textContent)
  expect(entries).toEqual(['打开文件', '在文件夹中显示', '|', '复制下载链接', '复制文件名', '|', '从列表中移除'])
})

it('下载行的内联按钮不触发行菜单，右键仍可打开菜单', async () => {
  const f = await fixture(); await act(async () => f.downloads.emit({ type: 'snapshot', download: { downloadId: '11111111-1111-4111-8111-111111111111', guestWebContentsId: 1, filename: 'proof.txt', origin: 'http://localhost:9375', mimeType: 'text/plain', receivedBytes: 18, totalBytes: 18, createdAtMs: 1, updatedAtMs: 2, completedAtMs: 2, status: 'completed', canResume: false, canCopyLink: true, errorCode: null } })); await f.render(h(BrowserDownloads, { id: 'browser:test', visible: true })); await click(f.el.querySelector('[aria-label="下载"]')!); const open = document.querySelector('[aria-label="打开文件"]')!; await key(open, 'Enter'); expect(document.querySelector('[role="menu"]')).toBeNull(); await click(open); expect(f.guest.performDownloadAction).toHaveBeenCalledWith({ downloadId: '11111111-1111-4111-8111-111111111111', action: 'open' }); const row = document.querySelector('[role="dialog"] [tabindex="0"][data-state]')!; await act(async () => {row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));await new Promise(requestAnimationFrame)}); expect(document.querySelector('[role="menu"]')).not.toBeNull()
})

it('浏览历史单行排布，勾选与更多菜单不触发整行打开，清理弹窗的类别行是整行复选按钮', async () => {
  const f = await fixture(); const now = Date.now()
  f.guest.listVisits.mockResolvedValue([{ url: 'https://example.com/page', title: 'Example', visitMs: now, faviconUrl: 'https://example.com/favicon.ico' }, { url: 'https://other.test/', title: '', visitMs: now - 1000 }] as never)
  f.shell.openSettings('browserData'); await act(async () => f.shell.setSettingsDetail('history')); await f.render(h(BrowserSettings))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
  expect(f.el.textContent).toContain('全部历史记录'); expect([...f.el.querySelectorAll('button')].some(button => button.textContent?.includes('移除所选'))).toBe(false)
  const header = f.el.querySelector<HTMLButtonElement>('button[aria-expanded]')!; expect(header.textContent).toContain('2'); await click(header)
  const rows = f.el.querySelectorAll('li'); expect(rows).toHaveLength(2); expect(rows[0].querySelector('img')?.getAttribute('src')).toBe('https://example.com/favicon.ico'); expect(rows[1].textContent).toContain('other.test')
  const newChat = vi.spyOn(f.shell.sidebar, 'newChat'); await click(rows[0].querySelector('input[type=checkbox]')!); expect(newChat).not.toHaveBeenCalled()
  expect([...f.el.querySelectorAll('button')].some(button => button.textContent?.includes('移除所选'))).toBe(true)
  await act(async () => { rows[0].querySelector('[aria-label="更多操作"]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })) })
  const remove = [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.includes('移除'))!; await click(remove)
  expect(f.guest.removeVisits).toHaveBeenCalledWith({ urls: ['https://example.com/page'] }); expect(newChat).not.toHaveBeenCalled()
  await act(async () => f.shell.setSettingsDetail(null)); await act(async () => {}); const open = [...f.el.querySelectorAll('button')].find(button => button.textContent?.includes('清除数据'))!; expect(open.disabled).toBe(false); await click(open)
  const boxes = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[role="checkbox"]'); expect(boxes).toHaveLength(3); expect(boxes[0].getAttribute('aria-checked')).toBe('true')
  await click(boxes[0]); expect(boxes[0].getAttribute('aria-checked')).toBe('false'); expect(boxes[0].querySelector('svg')).toBeNull()
})
