// @vitest-environment jsdom
import { act, createElement as h, Fragment } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppUpdateCheck, AppUpdater } from '@ftai/plugin-sdk-internal/app'
import type { MessageResources } from '@/i18n/react'
import { renderFixture } from './helpers/react-render'
import { createUpdater } from '../packages/plugins/update/src/client/react/runtime'
import { createViews } from '../packages/plugins/update/src/client/react/Views'
import zhCN from '../packages/plugins/update/src/client/i18n/zh-CN'
import enUS from '../packages/plugins/update/src/client/i18n/en-US'

// SDK 的声明入口只在插件构建时改写到应用；跨包源码测试按真实解析路径接上真正的设置组件和弹窗。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => ({
  ...await import('@/components/react/ui/Dialog'),
  ...await import('@/components/react/ui/Button'),
  ...await import('@/components/react/ui/Switch'),
  ...await import('@/components/react/ui/Tooltip'),
  ...await import('@/components/react/settings/SettingsPage'),
  ...await import('@/components/react/settings/SettingsGroup'),
  ...await import('@/components/react/settings/SettingsRow'),
  ...await import('@/components/react/chat/Markdown'),
  useMessages: (scope: unknown) => scope,
}))
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({ useInternalUser: () => false }))

const dto = (action: AppUpdateCheck['action'] = 'optional'): AppUpdateCheck => ({ version: '1.1.0', currentVersion: '1.0.0', action, releaseNotes: '修复了一些问题' })
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllGlobals(); document.body.replaceChildren() })

async function fixture(updater: Partial<AppUpdater>, auto = true) {
  const host = await renderFixture()
  const progress = new Set<(value: { total: number; transferred: number }) => void>()
  const port: AppUpdater = {
    check: vi.fn(async () => null), setIdentity: vi.fn(async () => {}), download: vi.fn(async () => {}), install: vi.fn(async () => {}), isMeteredNetwork: vi.fn(async () => false),
    onDownloadProgress: handler => { progress.add(handler); return () => { progress.delete(handler) } }, ...updater,
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const runtime = createUpdater(port, { get: async (key, value) => key === 'auto-download' ? auto : value, set: async () => {} }, '1.0.0', logger)
  const scope = host.app.foundation.messages.scope({ 'zh-CN': zhCN, 'en-US': enUS } as unknown as MessageResources)
  const { Settings, Overlay } = createViews(runtime, scope)
  await act(async () => {
    runtime.start()
    await host.render(h(Fragment, null, h(Settings), h(Overlay)))
    // 不等 runtime.ready()：「检查中」的用例里检查一直不返回。
    await new Promise(resolve => setTimeout(resolve))
  })
  cleanups.push(async () => { await host.dispose(); runtime.dispose() })
  const firstCard = () => host.el.querySelector('.settings-card')!
  return {
    port, progress, runtime, firstCard, services: host.services,
    text: () => firstCard().textContent ?? '',
    buttons: () => [...firstCard().querySelectorAll('button')].map(button => button.textContent),
    click: (label: string) => act(async () => { [...firstCard().querySelectorAll('button')].find(button => button.textContent === label)!.click() }),
    dialog: () => document.querySelector('[role="dialog"]'),
  }
}

it('已是最新：显示当前版本与上次检查时间；页内检查不弹窗，下面保留两个开关', async () => {
  const f = await fixture({})
  expect(f.text()).toContain('您使用的就是最新版本')
  expect(f.text()).toContain('当前版本 v1.0.0 · 上次检查：')
  expect(f.buttons()).toEqual(['检查更新'])
  const switches = document.querySelectorAll('.settings-card')[1]!.querySelectorAll('[role="switch"]')
  expect(switches).toHaveLength(2)

  await f.click('检查更新')
  expect(f.port.check).toHaveBeenCalledTimes(2)
  expect(f.dialog()).toBeNull()
})

it('检查中按钮不可点，下一轮结果回来后恢复', async () => {
  let finish!: (value: AppUpdateCheck | null) => void
  const f = await fixture({ check: vi.fn(() => new Promise<AppUpdateCheck | null>(resolve => { finish = resolve })) })
  expect(f.text()).toContain('正在检查更新')
  expect(f.text()).toContain('当前版本 v1.0.0')
  expect(f.firstCard().querySelector('button')!.disabled).toBe(true)
  await act(async () => { finish(null) })
  expect(f.firstCard().querySelector('button')!.disabled).toBe(false)
})

it('有新版本：显示新旧版本号与更新说明；下载中只有进度条，下载完自动安装', async () => {
  let finish!: () => void
  const f = await fixture({ check: vi.fn(async () => dto()), download: vi.fn(() => new Promise<void>(resolve => { finish = resolve })) }, false)
  expect(f.text()).toContain('FtAi Desktop v1.1.0 已可用，您当前使用的是 v1.0.0。')
  expect(f.text()).toContain('更新说明')
  expect(f.text()).toContain('修复了一些问题')
  expect(f.buttons()).toEqual(['下载并安装'])

  await f.click('下载并安装')
  expect(f.buttons()).toEqual([])
  const bar = f.firstCard().querySelector('[role="progressbar"]')!
  expect(bar.hasAttribute('aria-valuenow')).toBe(false)
  await act(async () => { for (const handler of f.progress) handler({ total: 200, transferred: 50 }) })
  expect(bar.getAttribute('aria-valuenow')).toBe('25')
  expect(f.text()).toContain('25%')

  await act(async () => { finish() })
  expect(f.port.install).toHaveBeenCalledOnce()
  expect(f.buttons()).toEqual([])
  expect(f.text()).toContain('正在重新启动')
  expect(f.dialog()).toBeNull()
})

it('更新说明按 Markdown 渲染：设置页与弹窗都不露原始标记，链接走应用的链接确认', async () => {
  const releaseNotes = '## 新功能\n\n- **自选**支持 `分组`\n\n第一行\n第二行\n\n[详情](https://example.com/notes)\n\n<img src=x onerror=alert(1)>'
  const f = await fixture({ check: vi.fn(async () => ({ ...dto(), releaseNotes })) }, false)
  await act(async () => f.runtime.setDialogOpen(true))
  for (const notes of [f.firstCard().querySelector('.markdown-view')!, f.dialog()!.querySelector('.markdown-view')!]) {
    expect(notes.querySelector('h2')!.textContent).toBe('新功能')
    expect(notes.querySelector('li strong')!.textContent).toBe('自选')
    expect(notes.querySelector('li code')!.textContent).toBe('分组')
    // 发布流水线写的是纯文本行，单个换行必须保留，与之前的 pre-wrap 一致。
    expect(notes.querySelector('p br')).not.toBeNull()
    expect(notes.textContent).not.toContain('##')
    // 清单内容不能借 Markdown 塞进可执行的 HTML。
    expect(notes.querySelector('img')).toBeNull()
  }
  await act(async () => f.dialog()!.querySelector<HTMLAnchorElement>('a[data-resource-href]')!.click())
  expect(f.services.content.links.resolve).toHaveBeenCalledWith('https://example.com/notes', undefined)
})

it('已下载：显示新旧版本号与更新说明，立即重启', async () => {
  const f = await fixture({ check: vi.fn(async () => dto()) })
  expect(f.text()).toContain('v1.0.0 → v1.1.0')
  expect(f.text()).toContain('修复了一些问题')
  expect(f.buttons()).toEqual(['立即重启'])
  expect(f.dialog()).toBeNull()
  await f.click('立即重启')
  expect(f.port.install).toHaveBeenCalledOnce()
})

it('后台检查失败显示原因和重试，重试不弹窗', async () => {
  const check = vi.fn<AppUpdater['check']>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null)
  const f = await fixture({ check })
  expect(f.text()).toContain('检查更新失败')
  expect(f.text()).toContain('暂时无法连接更新服务器，请稍后重试。（offline）')
  expect(f.firstCard().querySelector('.settings-row-attention')).not.toBeNull()
  expect(f.buttons()).toEqual(['重试'])
  expect(f.dialog()).toBeNull()

  await f.click('重试')
  expect(f.text()).toContain('您使用的就是最新版本')
  expect(f.firstCard().querySelector('.settings-row-attention')).toBeNull()
  expect(f.dialog()).toBeNull()
})

it('下载失败在页内和弹窗都叫更新失败，不说成检查失败', async () => {
  const f = await fixture({ check: vi.fn(async () => dto()), download: vi.fn(async () => { throw new Error('disk full') }) }, false)
  await f.click('下载并安装')
  expect(f.text()).toContain('更新失败')
  expect(f.text()).not.toContain('检查更新失败')
  expect(f.buttons()).toEqual(['重试'])
  await act(async () => f.runtime.setDialogOpen(true))
  expect(f.dialog()!.textContent).toContain('更新失败')
  expect(f.dialog()!.textContent).not.toContain('检查更新失败')
})

it('强制更新下载好后仍弹锁定弹窗', async () => {
  const f = await fixture({ check: vi.fn(async () => dto('forced')) })
  expect(f.dialog()).not.toBeNull()
  expect(f.runtime.isLocked()).toBe(true)
  expect(f.buttons()).toEqual(['立即重启'])
})
