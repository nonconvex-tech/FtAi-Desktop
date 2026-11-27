// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserToolBackends } from '@/services/browser-tool.service'
import { renderFixture } from './helpers/react-render'
import { browserSettingsFixture, featureAvailabilityChannel } from './helpers/react-browser-settings'
import { browserCall, hostSession } from './helpers/react-application'
import './helpers/media-play'

/**
 * 渲染进程跟随管理端开关（能力键 `@ftai/browser-extension`），运行中当场生效：
 * - `stores/react/application.ts` 订阅能力键 `@ftai/browser-extension` 的可用性，第一份快照就绪后、以及每次变化时调用
 *   `setEnabled`，就绪前不调；
 * - 浏览器运行时的 `chromeEnabled` 读可用性：模型调浏览器工具时有没有 Chrome 那一套后端跟着当前值走，不用重启
 *   （设置页有没有 Chrome 分组由 browser-extension-download-guide 的真实 DOM 用例测）。
 * 应用由真实的 createApplication 组装，只在服务边界换替身；运行时替身上静态的 `chromeEnabled: true` 拿掉，证明值来自可用性。
 */
const KEY = (JSON.parse(readFileSync('apps/browser-extension/package.json', 'utf8')) as { name: string }).name
const on = { [KEY]: { available: true, internalOnly: false } }
const off = { [KEY]: { available: false, internalOnly: false } }

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

/** 真实应用；可用性的第一份快照由用例自己推（`initial` 给了时订阅即到）。 */
async function app(initial?: Record<string, { available: boolean; internalOnly: boolean }>) {
  const ports = browserSettingsFixture()
  const availability = featureAvailabilityChannel(initial)
  const setEnabled = vi.fn(async () => ({ ok: true as const, data: null }))
  // 两个端口都是同一个 browserExternalService，哪个调都算
  Object.assign(ports.chrome, { setEnabled })
  Object.assign(ports.services.browserRuntime.chrome, { setEnabled })
  delete (ports.services.browserRuntime as { chromeEnabled?: boolean }).chromeEnabled
  const f = await renderFixture({ ...ports, services: { ...ports.services, featureAvailability: availability.service } } as never)
  cleanup.push(f.dispose)
  const emit = (features: Record<string, { available: boolean; internalOnly: boolean }>) => act(async () => { availability.emit(features) })
  return { ...f, ports, availability, setEnabled, emit }
}

const calls = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.map(([params]) => params)

describe('setEnabled 跟随可用性', () => {
  it('第一份快照到之前不调；到了按它调；之后每次变化再调', async () => {
    const f = await app()
    await act(async () => {})
    expect(f.setEnabled).not.toHaveBeenCalled()
    await f.emit(on)
    expect(calls(f.setEnabled).at(-1)).toEqual({ enabled: true })
    await f.emit(off)
    expect(calls(f.setEnabled).at(-1)).toEqual({ enabled: false })
    await f.emit(on)
    expect(calls(f.setEnabled).at(-1)).toEqual({ enabled: true })
  })

  it('快照里没有这个键 → 告诉主进程关着', async () => {
    const f = await app({ '@ftai/plugin-remote-control': { available: true, internalOnly: false } })
    await vi.waitFor(() => expect(f.setEnabled).toHaveBeenCalled())
    expect(calls(f.setEnabled).at(-1)).toEqual({ enabled: false })
  })

  it('别的键变化不改变告诉主进程的值', async () => {
    const f = await app(on)
    await vi.waitFor(() => expect(f.setEnabled).toHaveBeenCalled())
    await f.emit({ ...on, '@ftai/plugin-remote-control': { available: false, internalOnly: false } })
    expect(calls(f.setEnabled).every((params) => (params as { enabled: boolean }).enabled === true)).toBe(true)
  })
})

/** 接上浏览器层，经真实的工具桥发一次浏览器调用，交回这次执行拿到的后端。 */
async function toolRunner(f: Awaited<ReturnType<typeof renderFixture>>) {
  const backends: BrowserToolBackends[] = []
  f.services.browserRuntime.execution.run.mockImplementation(async (_tool: unknown, _args: unknown, value: BrowserToolBackends) => {
    backends.push(value)
    return { kind: 'tabs' as const, tabs: [] }
  })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.app.workspace.selectSession('a')
  const layer = document.createElement('div'); document.body.append(layer)
  cleanup.push(async () => { layer.remove() })
  f.app.browserRuntime.setLayer(layer)
  await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
  return async (id: string) => {
    f.events.call.emit(browserCall(id, 'a'))
    await vi.waitFor(() => expect(f.services.browser.complete.mock.calls.some(([own]) => own === id)).toBe(true))
    return backends.at(-1)!
  }
}

describe('Chrome 那一套后端跟随可用性', () => {
  it('运行中关掉、再打开：模型下一次调用浏览器工具时，Chrome 那一套后端跟着当前值出现或消失', async () => {
    const f = await app(on)
    const run = await toolRunner(f)
    expect((await run('call-1')).chrome).not.toBeNull()
    await f.emit(off)
    expect((await run('call-2')).chrome).toBeNull()
    await f.emit(on)
    expect((await run('call-3')).chrome).not.toBeNull()
  })

  it('第一份快照到之前按关着', async () => {
    const f = await app()
    const run = await toolRunner(f)
    expect((await run('call-1')).chrome).toBeNull()
  })

  it('没有远程开关的服务（只有部分服务的组合）时按关着', async () => {
    const ports = browserSettingsFixture()
    delete (ports.services.browserRuntime as { chromeEnabled?: boolean }).chromeEnabled
    const { featureAvailability: _omitted, ...services } = ports.services as typeof ports.services & { featureAvailability?: unknown }
    const f = await renderFixture({ ...ports, services } as never)
    cleanup.push(f.dispose)
    const run = await toolRunner(f)
    expect((await run('call-1')).chrome).toBeNull()
  })
})

// 浏览器页始终在侧栏里，Chrome 部分由页内按开关显示，不另占一格、不带徽标。
it('开关不影响设置表：浏览器页始终在，Chrome 部分由页内按开关显示', async () => {
  const { settingsPages } = await import('@/components/react/settings/settings-pages')
  const { coreSettingsAvailable } = await import('@/stores/react/settings-pages')
  const app = { browserSettings: { services: {} } } as never
  const host = { registry: { store: { getState: () => ({ registrations: [] }) } } } as never
  const pages = settingsPages(host, { t: (key: string) => key } as never, app).flatMap(group => group.items)
  expect(pages.filter(page => page.id === 'browserExtension')).toHaveLength(0)
  expect(pages.map(page => page.id)).toContain('browserData')
  expect(coreSettingsAvailable(app, 'browserData')).toBe(true)
  expect(pages.every(page => !('badge' in page))).toBe(true)
})
