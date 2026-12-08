/**
 * 界面一半的状态与动作：用假 remote 驱动，核对设置页要显示的三项系统权限与「始终允许的应用」名单。
 *
 * 这里只测 `runtime`（纯逻辑），不碰 React 组件，也不连真宿主。
 */
import { describe, expect, it, vi } from 'vitest'
import type { RemoteResult } from '@ftai/plugin-sdk/remote'
import type {
  AppPermission,
  ComputerUseHostRemote,
  PermissionKind,
  RequestPermissionResult,
  SystemPermissions,
} from '../../src/client/host-remote.ts'
import { createComputerUseRuntime } from '../../src/client/react/runtime.ts'

const grantedNothing: SystemPermissions = {
  accessibility: false,
  screenRecording: false,
  inputMonitoring: false,
}

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

function failed(): RemoteResult<never> {
  return { ok: false, error: { code: 'internal', message: 'boom', details: {} } }
}

interface FakeOptions {
  apps?: readonly AppPermission[]
  permissions?: SystemPermissions
  listApps?: () => RemoteResult<AppPermission[]>
  system?: () => RemoteResult<SystemPermissions>
  revoke?: (bundleId: string) => RemoteResult<AppPermission[]>
  request?: (kind: PermissionKind) => RemoteResult<RequestPermissionResult>
}

/** 记下每次调用；默认全部成功，具体场景在 `options` 里覆盖某一次的结果。 */
function fakeRemote(options: FakeOptions = {}) {
  const calls = {
    list: 0,
    system: 0,
    revoke: [] as { bundleId: string }[],
    request: [] as { kind: PermissionKind }[],
  }
  const remote: ComputerUseHostRemote = {
    async listAppPermissions() {
      calls.list++
      return options.listApps?.() ?? ok([...(options.apps ?? [])])
    },
    async revokeAppPermission(params: { bundleId: string }) {
      calls.revoke.push(params)
      return (
        options.revoke?.(params.bundleId) ??
        ok([...(options.apps ?? [])].filter((app) => app.bundleId !== params.bundleId))
      )
    },
    async systemPermissions() {
      calls.system++
      return options.system?.() ?? ok(options.permissions ?? grantedNothing)
    },
    async requestPermission(params: { kind: PermissionKind }) {
      calls.request.push(params)
      return (
        options.request?.(params.kind) ??
        ok({ prompted: true, openedSettings: false, granted: true })
      )
    },
  }
  return { remote, calls }
}

const safari: AppPermission = { bundleId: 'com.apple.Safari', name: 'Safari' }
const notes: AppPermission = { bundleId: 'com.apple.Notes', name: 'Notes' }

describe('电脑操控设置页的状态与动作', () => {
  it('初始状态三项权限都是未知、名单为空、没有错误', () => {
    const fake = fakeRemote()
    const runtime = createComputerUseRuntime(fake.remote, () => {})

    expect(runtime.getSnapshot()).toEqual({
      permissions: {
        accessibility: 'unknown',
        screenRecording: 'unknown',
        inputMonitoring: 'unknown',
      },
      apps: [],
      error: null,
    })
  })

  it('初次加载同时查系统权限与应用名单，两个结果都写进状态', async () => {
    const fake = fakeRemote({
      permissions: { accessibility: true, screenRecording: false, inputMonitoring: false },
      apps: [safari],
    })
    const runtime = createComputerUseRuntime(fake.remote, () => {})

    await runtime.load()

    expect(fake.calls.system).toBe(1)
    expect(fake.calls.list).toBe(1)
    const snapshot = runtime.getSnapshot()
    expect(snapshot.permissions).toEqual({
      accessibility: 'granted',
      screenRecording: 'denied',
      inputMonitoring: 'denied',
    })
    expect(snapshot.apps).toEqual([safari])
  })

  it('查系统权限失败时三项都是未知而不是未授权，应用名单照常读', async () => {
    const fake = fakeRemote({ apps: [safari], system: () => failed() })
    const runtime = createComputerUseRuntime(fake.remote, () => {})

    await runtime.load()

    const snapshot = runtime.getSnapshot()
    expect(snapshot.permissions).toEqual({
      accessibility: 'unknown',
      screenRecording: 'unknown',
      inputMonitoring: 'unknown',
    })
    expect(snapshot.apps).toEqual([safari]) // 一项失败不影响另一项
    expect(snapshot.error).toBe('internal')
  })

  it('加载失败后可以重试，成功时清掉错误', async () => {
    let fail = true
    const fake = fakeRemote({
      system: () =>
        fail
          ? failed()
          : ok({ accessibility: true, screenRecording: true, inputMonitoring: false }),
    })
    const runtime = createComputerUseRuntime(fake.remote, () => {})

    await runtime.load()
    expect(runtime.getSnapshot().permissions.accessibility).toBe('unknown')

    fail = false
    await runtime.load()

    const snapshot = runtime.getSnapshot()
    expect(snapshot.permissions).toEqual({
      accessibility: 'granted',
      screenRecording: 'granted',
      inputMonitoring: 'denied',
    })
    expect(snapshot.error).toBeNull()
  })

  it('点授权按钮时把页面上的那一项作为 kind 传下去', async () => {
    const fake = fakeRemote()
    const runtime = createComputerUseRuntime(fake.remote, () => {})
    await runtime.load()

    await runtime.requestPermission('screenRecording')

    expect(fake.calls.request).toEqual([{ kind: 'screenRecording' }])
  })

  it('授权结果为 granted 时那一行立刻变已授权', async () => {
    const fake = fakeRemote({
      request: () => ok({ prompted: true, openedSettings: false, granted: true }),
    })
    const track = vi.fn()
    const runtime = createComputerUseRuntime(fake.remote, () => {}, track)
    await runtime.load()

    await runtime.requestPermission('accessibility')

    expect(runtime.getSnapshot().permissions).toEqual({
      accessibility: 'granted',
      screenRecording: 'denied',
      inputMonitoring: 'denied',
    })
    expect(track).toHaveBeenCalledExactlyOnceWith('permission.request', { kind: 'accessibility', granted: true })
  })

  it('打开系统设置且未授权时那一行保持未授权', async () => {
    const fake = fakeRemote({
      request: () => ok({ prompted: false, openedSettings: true, granted: false }),
    })
    const runtime = createComputerUseRuntime(fake.remote, () => {})
    await runtime.load()

    await runtime.requestPermission('screenRecording')

    const snapshot = runtime.getSnapshot()
    expect(snapshot.permissions.screenRecording).toBe('denied')
    expect(snapshot.error).toBeNull()
  })

  it('页面重新可见时只再查一次系统权限，状态跟着更新', async () => {
    let accessibility = false
    const fake = fakeRemote({
      system: () => ok({ accessibility, screenRecording: false, inputMonitoring: false }),
      apps: [safari],
    })
    const runtime = createComputerUseRuntime(fake.remote, () => {})
    await runtime.load()
    expect(runtime.getSnapshot().permissions.accessibility).toBe('denied')

    accessibility = true
    await runtime.refreshPermissions()

    expect(runtime.getSnapshot().permissions.accessibility).toBe('granted')
    expect(fake.calls.system).toBe(2)
    expect(fake.calls.list).toBe(1) // 重新可见只查系统权限，不重读应用名单
  })

  it('移除应用时用返回的完整名单替换本地列表', async () => {
    const replacement: AppPermission[] = [
      { bundleId: 'com.apple.Notes', name: 'Notes (updated)' },
      { bundleId: 'com.apple.Preview', name: 'Preview' },
    ]
    const fake = fakeRemote({
      apps: [safari, notes],
      revoke: () => ok(replacement),
    })
    const runtime = createComputerUseRuntime(fake.remote, () => {})
    await runtime.load()

    await runtime.revokeApp(safari.bundleId)

    expect(fake.calls.revoke).toEqual([{ bundleId: safari.bundleId }])
    expect(runtime.getSnapshot().apps).toEqual(replacement) // 用宿主返回的名单，不能本地删掉就算
  })

  it('移除失败时列表保持原样，错误码写进状态', async () => {
    const fake = fakeRemote({ apps: [safari, notes], revoke: () => failed() })
    const runtime = createComputerUseRuntime(fake.remote, () => {})
    await runtime.load()

    await runtime.revokeApp(safari.bundleId)

    const snapshot = runtime.getSnapshot()
    expect(snapshot.apps).toEqual([safari, notes])
    expect(snapshot.error).toBe('internal')
  })

  it('skipSystemPermissions（Windows）跳过系统权限查询与切窗刷新，只读写始终允许的应用名单', async () => {
    const fake = fakeRemote({ apps: [safari], system: () => failed() })
    const runtime = createComputerUseRuntime(fake.remote, () => {}, () => {}, {
      skipSystemPermissions: true,
    })

    await runtime.load()
    await runtime.refreshPermissions()

    expect(fake.calls.system).toBe(0)
    expect(fake.calls.list).toBe(1)
    expect(runtime.getSnapshot().apps).toEqual([safari])
    expect(runtime.getSnapshot().error).toBeNull()
  })
})
