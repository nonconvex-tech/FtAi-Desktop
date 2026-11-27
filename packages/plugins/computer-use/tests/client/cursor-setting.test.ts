/**
 * 画中画：「电脑操控」设置页的「在屏幕上显示操控光标」（状态与动作，用假 remote 驱动，不碰 React 组件）。
 *
 * 场景「『电脑操控』设置页关掉『在屏幕上显示操控光标』」（默认开着），与「设置开关」：
 * 开关存在宿主一侧，设置页只经 `cursorSetting` / `setCursorSetting` 读写。中英文案两份都要有。
 *
 * 快照只核对 `showCursor`、`saving`、`error` 三个字段（`toMatchObject`）：设置页按失败的是读还是写挑提示，
 * 实现可以给快照加字段；读写失败时页面上显示什么，由根目录 `tests/computer-use-settings-cursor.test.ts` 按真实页面核对。
 */
import { describe, expect, it, vi } from 'vitest'
import type { RemoteResult } from '@ftai/plugin-sdk/remote'
import type { ComputerUseCursorSetting } from '../../src/client/host-types.ts'
import { createCursorSettingRuntime } from '../../src/client/react/cursor-setting.ts'
import zhCN from '../../src/client/i18n/zh-CN.ts'
import enUS from '../../src/client/i18n/en-US.ts'
// 与 Rust 一侧共用的契约：开关写不进去时宿主回的错误码。
import contract from '../../../../../apps/rust-host/plugins/computer-use/tests/fixtures/views-contract.json'

/** 开关写不进去时宿主回的错误码，从契约读，不写死（Rust 一侧的 views_remote.rs 让开关文件写不进去、核对回的是它）。 */
const NOT_SAVED = contract.setCursorSetting.notSavedCode

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

function failed(code = 'internal'): RemoteResult<never> {
  return { ok: false, error: { code, message: 'boom', details: {} } as never }
}

/** 可控的 Promise：测试决定什么时候、以什么结果回来。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fakeRemote(options: {
  read?: () => RemoteResult<ComputerUseCursorSetting> | Promise<RemoteResult<ComputerUseCursorSetting>>
  write?: (setting: ComputerUseCursorSetting) => RemoteResult<ComputerUseCursorSetting> | Promise<RemoteResult<ComputerUseCursorSetting>>
} = {}) {
  const writes: ComputerUseCursorSetting[] = []
  const remote = {
    cursorSetting: vi.fn(async () => (await options.read?.()) ?? ok({ showCursor: true })),
    setCursorSetting: vi.fn(async (setting: ComputerUseCursorSetting) => {
      writes.push(setting)
      return (await options.write?.(setting)) ?? ok(setting)
    }),
  }
  return { remote, writes }
}

describe('在屏幕上显示操控光标', () => {
  it('没读到之前显示开着（默认开）', () => {
    const { remote } = fakeRemote()
    const runtime = createCursorSettingRuntime(remote, vi.fn())
    expect(runtime.getSnapshot()).toMatchObject({ showCursor: true, saving: false, error: null })
  })

  it('进设置页读宿主的开关：关着就显示关着', async () => {
    const { remote } = fakeRemote({ read: () => ok({ showCursor: false }) })
    const runtime = createCursorSettingRuntime(remote, vi.fn())

    await runtime.load()

    expect(remote.cursorSetting).toHaveBeenCalledTimes(1)
    expect(runtime.getSnapshot().showCursor).toBe(false)
    expect(runtime.getSnapshot().error).toBeNull()
  })

  it('读失败时照默认显示开着，记下错误码并告警', async () => {
    const warn = vi.fn()
    const { remote } = fakeRemote({ read: () => failed('internal') })
    const runtime = createCursorSettingRuntime(remote, warn)

    await runtime.load()

    expect(runtime.getSnapshot()).toMatchObject({ showCursor: true, saving: false, error: 'internal' })
    expect(warn).toHaveBeenCalled()
  })

  it('关掉：写进宿主，写入期间标记正在保存，写完显示关着', async () => {
    const pending = deferred<RemoteResult<ComputerUseCursorSetting>>()
    const { remote, writes } = fakeRemote({ write: () => pending.promise })
    const runtime = createCursorSettingRuntime(remote, vi.fn())
    const listener = vi.fn()
    runtime.subscribe(listener)

    const done = runtime.setShowCursor(false)
    expect(writes).toEqual([{ showCursor: false }])
    expect(runtime.getSnapshot()).toMatchObject({ showCursor: false, saving: true })
    pending.resolve(ok({ showCursor: false }))
    await done

    expect(runtime.getSnapshot()).toMatchObject({ showCursor: false, saving: false, error: null })
    expect(listener).toHaveBeenCalled()
  })

  it('写失败：开关回到改之前的值，记下错误码', async () => {
    const warn = vi.fn()
    const { remote } = fakeRemote({ write: () => failed(NOT_SAVED) })
    const runtime = createCursorSettingRuntime(remote, warn)

    await runtime.setShowCursor(false)

    expect(runtime.getSnapshot()).toMatchObject({ showCursor: true, saving: false, error: NOT_SAVED })
    expect(warn).toHaveBeenCalled()
  })

  it('再打开：错误清掉', async () => {
    let fail = true
    const { remote } = fakeRemote({ write: (setting) => (fail ? failed(NOT_SAVED) : ok(setting)) })
    const runtime = createCursorSettingRuntime(remote, vi.fn())
    await runtime.setShowCursor(false)
    fail = false

    await runtime.setShowCursor(false)

    expect(runtime.getSnapshot()).toMatchObject({ showCursor: false, saving: false, error: null })
  })

  it('没变化时快照是同一个引用', async () => {
    const { remote } = fakeRemote()
    const runtime = createCursorSettingRuntime(remote, vi.fn())
    const before = runtime.getSnapshot()

    await runtime.load()

    expect(runtime.getSnapshot()).toBe(before)
  })

  it('撤销之后迟到的结果不再写回', async () => {
    const pending = deferred<RemoteResult<ComputerUseCursorSetting>>()
    const { remote } = fakeRemote({ read: () => pending.promise })
    const runtime = createCursorSettingRuntime(remote, vi.fn())
    const listener = vi.fn()
    runtime.subscribe(listener)

    const loading = runtime.load()
    runtime.dispose()
    pending.resolve(ok({ showCursor: false }))
    await loading

    expect(listener).not.toHaveBeenCalled()
    expect(runtime.getSnapshot().showCursor).toBe(true)
  })
})

describe('文案', () => {
  it('中英两份都有这一行的标题与说明', () => {
    const zh = zhCN as Record<string, unknown>, en = enUS as Record<string, unknown>
    const zhCursor = zh.cursor as Record<string, string> | undefined
    const enCursor = en.cursor as Record<string, string> | undefined
    expect(zhCursor?.title).toBe('在屏幕上显示操控光标')
    expect(zhCursor?.description).toEqual(expect.any(String))
    expect(enCursor?.title).toEqual(expect.any(String))
    expect(enCursor?.description).toEqual(expect.any(String))
    expect(enCursor?.title, '英文不能直接抄中文').not.toBe(zhCursor?.title)
  })
})
