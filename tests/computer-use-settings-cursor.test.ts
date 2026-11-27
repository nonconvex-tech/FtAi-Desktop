// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import contract from '../apps/rust-host/plugins/computer-use/tests/fixtures/views-contract.json'

/**
 * 电脑操控设置页「在屏幕上显示操控光标」读写失败时的提示。
 *
 * 场景：切换这个开关，写入失败——不论错误码是保存失败、宿主断开还是 remote 自己抛错（折成内部错误）。
 * 预期：提示保存失败，开关回到改之前的值；不提示「读取失败，暂按开着显示」。读取失败时照旧提示读取失败、按开着显示。
 *
 * 渲染真实的设置页，挂真实的开关运行时（`createCursorSettingRuntime`），只把宿主的 remote 换成假的：
 * 设置页怎么知道失败的是读还是写，由实现决定，这里只看页面上的提示与开关。
 * `@ftai/plugin-sdk/app` 换成应用真实的公开实现，`useMessages` 直接返回文案键（同 `computer-use-settings-refresh.test.ts`）。
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../packages/plugin-sdk/lib/app.js', async () => ({
  ...(await import('@/public-api')),
  useMessages: () => ({ t: (key: string) => key }),
}))
vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { createSettings } = await import('../packages/plugins/computer-use/src/client/react/Settings')
const { createCursorSettingRuntime } = await import('../packages/plugins/computer-use/src/client/react/cursor-setting')
const { TooltipProvider } = await import('@/components/react/ui/Tooltip')
const { CoreMessagesProvider } = await import('@/composables/react/useCoreMessages')
const { createApplication } = await import('@/stores/react/application')
const { applicationFixture } = await import('./helpers/react-application')

type Setting = { showCursor: boolean }
type Result = { ok: true; value: Setting } | { ok: false; error: { code: string; message: string; details: Record<string, never> } }
/** 一次读或写的回法：成功、按这个错误码失败，或 remote 自己抛错。 */
type Reply = Setting | { code: string } | 'throws'

function answer(reply: Reply): Result {
  if (reply === 'throws') throw new Error('remote 自己抛错')
  if ('code' in reply) return { ok: false, error: { code: reply.code, message: 'boom', details: {} } }
  return { ok: true, value: reply }
}

/** 宿主的光标开关 remote：读、写各按给定的回法答。 */
function fakeRemote(read: Reply, write: Reply) {
  return {
    cursorSetting: vi.fn(async () => answer(read)),
    setCursorSetting: vi.fn(async () => answer(write)),
  }
}

/** 系统权限与应用名单：这里不关心，给一份读好了的快照。 */
function permissionsRuntime() {
  const snapshot = {
    permissions: { accessibility: 'granted', screenRecording: 'granted', inputMonitoring: 'granted' },
    apps: [],
    loading: false,
    error: null,
  }
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    load: vi.fn(async () => {}),
    refreshPermissions: vi.fn(async () => {}),
    requestPermission: vi.fn(async () => {}),
    revokeApp: vi.fn(async () => {}),
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/** 打开设置页：进页面时读一次开关，等读完。 */
async function openSettings(remote: ReturnType<typeof fakeRemote>) {
  const cursor = createCursorSettingRuntime(remote as never, vi.fn())
  const Settings = createSettings(permissionsRuntime() as never, {} as never, cursor)
  const application = createApplication(applicationFixture().services)
  await application.ready
  await act(async () => {
    root.render(
      h(CoreMessagesProvider, { messages: application.foundation.messages }, h(TooltipProvider, null, h(Settings))),
    )
  })
  await vi.waitFor(() => { expect(remote.cursorSetting).toHaveBeenCalled() })
  await act(async () => { await Promise.resolve() })
}

function cursorSwitch(): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="cursor.title"]')
  if (!found) throw new Error('找不到「在屏幕上显示操控光标」的开关')
  return found
}

/** 页面上所有提示的文案键。 */
function alerts(): string[] {
  return [...container.querySelectorAll('[role="alert"]')].map(node => node.textContent ?? '')
}

describe('在屏幕上显示操控光标：写入失败', () => {
  const failures: Array<[string, Reply]> = [
    ['保存失败（契约里的错误码）', { code: contract.setCursorSetting.notSavedCode }],
    ['宿主断开', { code: 'unavailable' }],
    ['内部错误', { code: 'internal' }],
    ['remote 自己抛错', 'throws'],
  ]

  it.each(failures)('%s：提示保存失败，开关回到改之前的值，不提示读取失败', async (_label, write) => {
    const remote = fakeRemote({ showCursor: true }, write)
    await openSettings(remote)
    expect(cursorSwitch().getAttribute('aria-checked'), '前提：读到开着').toBe('true')
    expect(alerts(), '前提：读成功，没有提示').toEqual([])

    await act(async () => { cursorSwitch().click() })
    await vi.waitFor(() => { expect(remote.setCursorSetting).toHaveBeenCalledWith({ showCursor: false }) })
    await act(async () => { await Promise.resolve() })

    await vi.waitFor(() => { expect(alerts()).toContain('cursor.saveFailed') })
    expect(alerts(), '写失败不能说成读取失败、暂按开着显示').not.toContain('cursor.loadFailed')
    expect(cursorSwitch().getAttribute('aria-checked'), '开关回到改之前的值').toBe('true')
    expect(cursorSwitch().disabled, '写完不再禁用').toBe(false)
  })

  it('读到关着时打开失败：同样提示保存失败，开关回到关着', async () => {
    const remote = fakeRemote({ showCursor: false }, { code: 'internal' })
    await openSettings(remote)
    expect(cursorSwitch().getAttribute('aria-checked'), '前提：读到关着').toBe('false')

    await act(async () => { cursorSwitch().click() })
    await vi.waitFor(() => { expect(remote.setCursorSetting).toHaveBeenCalledWith({ showCursor: true }) })
    await act(async () => { await Promise.resolve() })

    await vi.waitFor(() => { expect(alerts()).toContain('cursor.saveFailed') })
    expect(alerts()).not.toContain('cursor.loadFailed')
    expect(cursorSwitch().getAttribute('aria-checked')).toBe('false')
  })
})

describe('在屏幕上显示操控光标：读取失败', () => {
  it.each<[string, Reply]>([
    ['内部错误', { code: 'internal' }],
    ['remote 自己抛错', 'throws'],
  ])('%s：照旧提示读取失败，开关按开着显示', async (_label, read) => {
    const remote = fakeRemote(read, { showCursor: false })
    await openSettings(remote)

    await vi.waitFor(() => { expect(alerts()).toContain('cursor.loadFailed') })
    expect(alerts()).not.toContain('cursor.saveFailed')
    expect(cursorSwitch().getAttribute('aria-checked'), '读失败按开着显示').toBe('true')
  })
})
