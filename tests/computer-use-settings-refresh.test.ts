// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 电脑操控设置页「系统权限」旁的手动刷新按钮（合入后待办第 1 条，MR !72 评审）。
 *
 * 反馈：点下后图标转动，至少转满一圈，停在整圈处换成对勾 1.5 秒，再复原。
 * 评审指出：对勾显示期间再点一次，上一轮还没触发的 1.5 秒定时器到期会把新一轮提前复位——
 * 新一轮还在读时转圈提前停，读完时对勾提前消失。这里用假定时器复现。
 *
 * `@ftai/plugin-sdk/app` 换成应用真实的公开实现，只把 `useMessages` 换成直接返回文案键；
 * 运行时换成假的，`refreshPermissions` 的完成时机由用例控制。
 */

// 让 React 知道这里用 act 驱动（否则每次更新都打一条警告）。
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

type Snapshot = {
  permissions: { accessibility: 'granted'; screenRecording: 'granted'; inputMonitoring: 'granted' }
  apps: never[]
  loading: boolean
  error: null
}

function fakeRuntime() {
  const snapshot: Snapshot = {
    permissions: { accessibility: 'granted', screenRecording: 'granted', inputMonitoring: 'granted' },
    apps: [],
    loading: false,
    error: null,
  }
  const pending: Array<() => void> = []
  return {
    pending,
    runtime: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      load: vi.fn(async () => {}),
      // 每次刷新返回一个由用例放行的 Promise。
      refreshPermissions: vi.fn(() => new Promise<void>((resolve) => pending.push(resolve))),
      requestPermission: vi.fn(async () => {}),
      revokeApp: vi.fn(async () => {}),
    },
  }
}

/**
 * 「在屏幕上显示操控光标」的运行时（插件入口总会给这个参数）。这里不关心它，用真实的运行时挂一个读写都成功的假 remote，
 * 快照的形状随实现走。
 */
function cursorRuntime() {
  return createCursorSettingRuntime({
    cursorSetting: async () => ({ ok: true as const, value: { showCursor: true } }),
    setCursorSetting: async (setting: { showCursor: boolean }) => ({ ok: true as const, value: setting }),
  } as never, vi.fn())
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
  vi.useRealTimers()
})

function button(): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(
    'button[aria-label="permissions.refresh"], button[aria-label="permissions.refreshed"]',
  )
  if (!found) throw new Error('找不到刷新按钮')
  return found
}

function stateOf(): 'idle' | 'refreshing' | 'refreshed' {
  const el = button()
  if (el.getAttribute('aria-label') === 'permissions.refreshed') return 'refreshed'
  return el.querySelector('.animate-spin') ? 'refreshing' : 'idle'
}

async function click() {
  await act(async () => {
    button().click()
  })
}

async function finish(pending: Array<() => void>) {
  await act(async () => {
    pending.shift()?.()
    await Promise.resolve()
  })
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

describe('电脑操控设置页的手动刷新', () => {
  it('对勾显示期间再刷新一次，上一轮的定时器不把新一轮提前复位', async () => {
    const { runtime, pending } = fakeRuntime()
    const Settings = createSettings(runtime as never, {} as never, cursorRuntime())
    // 设置页的公共组件要应用的核心文案：先用真定时器把应用建好，再切到假定时器。
    const application = createApplication(applicationFixture().services)
    await application.ready
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
    await act(async () => {
      root.render(
        h(CoreMessagesProvider, { messages: application.foundation.messages }, h(TooltipProvider, null, h(Settings))),
      )
    })

    // 第一轮：读完后转满一圈（1 秒）换成对勾。
    await click()
    expect(stateOf()).toBe('refreshing')
    await finish(pending)
    await advance(1000)
    expect(stateOf()).toBe('refreshed')

    // 对勾显示 0.5 秒时再点：第二轮开始转，读还没回来。
    await advance(500)
    await click()
    expect(stateOf()).toBe('refreshing')

    // 第一轮的 1.5 秒定时器在这里到期：第二轮应当还在转。
    await advance(1000)
    expect(stateOf(), '第二轮还在读，转圈不能被第一轮的定时器停掉').toBe('refreshing')

    // 第二轮读完：停在整圈处换成对勾（读了几秒决定还要转多久），从出现那一刻起完整显示 1.5 秒。
    await finish(pending)
    for (let waited = 0; stateOf() !== 'refreshed' && waited < 2000; waited += 50) {
      await advance(50)
    }
    expect(stateOf()).toBe('refreshed')
    await advance(1400)
    expect(stateOf(), '对勾要显示满 1.5 秒').toBe('refreshed')
    await advance(200)
    expect(stateOf()).toBe('idle')
  })
})
