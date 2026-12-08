/**
 * 设置页的状态与动作（纯逻辑，React 组件从快照读、经动作写）。
 *
 * 状态只有两部分：三项系统权限、`始终允许的应用` 名单。查询失败时权限是 `unknown`
 * 而不是 `denied`——没读到不等于没授权，界面据此提示重试，不能误报成缺权限。
 *
 * 动作都不抛异常：失败的错误码写进快照的 `error`，成功后清空。
 */
import type {
  AppPermission,
  ComputerUseHostRemote,
  PermissionKind,
  SystemPermissions,
} from '../host-remote.ts'
import type { TrackingValue } from '@ftai/plugin-sdk-internal/app'

/** 一项系统权限在界面上的状态。查询失败是 `unknown`，不是 `denied`。 */
export type PermissionState = 'granted' | 'denied' | 'unknown'

export interface SystemPermissionStates {
  accessibility: PermissionState
  screenRecording: PermissionState
  inputMonitoring: PermissionState
}

export interface ComputerUseSnapshot {
  readonly permissions: SystemPermissionStates
  /** 「始终允许的应用」名单，按宿主返回的顺序。 */
  readonly apps: readonly AppPermission[]
  /** 最近一次失败的错误码（界面据此翻译）；没有失败时为 null。 */
  readonly error: string | null
}

export interface ComputerUseRuntime {
  /** 未变化时返回同一引用，供 useSyncExternalStore 订阅。 */
  getSnapshot(): ComputerUseSnapshot
  subscribe(listener: () => void): () => void
  /** 进设置页时调用：同时查系统权限与「始终允许的应用」名单。 */
  load(): Promise<void>
  /** 页面重新可见时调用：只再查系统权限，「始终允许的应用」名单不动。 */
  refreshPermissions(): Promise<void>
  /** 申请一项系统权限；结果里 `granted` 为真时那一项立即变已授权。 */
  requestPermission(kind: PermissionKind): Promise<void>
  /** 移除一个应用；用宿主返回的完整名单替换本地列表，不在本地删掉就算。 */
  revokeApp(bundleId: string): Promise<void>
  dispose(): void
}

/** 三项都未知：首次读取失败时的初始形态，也是查询系统权限失败时的形态。 */
function unknownPermissions(): SystemPermissionStates {
  return {
    accessibility: 'unknown',
    screenRecording: 'unknown',
    inputMonitoring: 'unknown',
  }
}

/** 宿主返回的布尔值折成界面状态。 */
function permissionsFrom(system: SystemPermissions): SystemPermissionStates {
  return {
    accessibility: system.accessibility ? 'granted' : 'denied',
    screenRecording: system.screenRecording ? 'granted' : 'denied',
    inputMonitoring: system.inputMonitoring ? 'granted' : 'denied',
  }
}

/**
 * 两次快照是否等价。等价时沿用旧引用：`useSyncExternalStore` 要求未变化时
 * `getSnapshot` 返回同一引用，否则每次读都会触发重渲染。
 */
function sameSnapshot(left: ComputerUseSnapshot, right: ComputerUseSnapshot): boolean {
  return (
    left.error === right.error &&
    left.apps === right.apps &&
    left.permissions.accessibility === right.permissions.accessibility &&
    left.permissions.screenRecording === right.permissions.screenRecording &&
    left.permissions.inputMonitoring === right.permissions.inputMonitoring
  )
}

export interface ComputerUseRuntimeOptions {
  /** Windows 桌面会话没有 macOS 的三项系统隐私开关，跳过系统权限查询与刷新，仅读写应用授权名单。 */
  skipSystemPermissions?: boolean
}

export function createComputerUseRuntime(
  remote: ComputerUseHostRemote,
  warn: (message: string, error: unknown) => void,
  /** 埋点：申请系统权限的结果与移除始终允许的应用。 */
  track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {},
  options: ComputerUseRuntimeOptions = {},
): ComputerUseRuntime {
  const skipSystemPermissions = options.skipSystemPermissions === true
  let snapshot: ComputerUseSnapshot = {
    permissions: unknownPermissions(),
    apps: [],
    error: null,
  }
  const listeners = new Set<() => void>()
  let disposed = false

  function commit(next: ComputerUseSnapshot): void {
    // 插件撤销后迟到的结果不再写回：界面已经卸掉，写进去只会留下一份无人回收的状态。
    if (disposed || sameSnapshot(snapshot, next)) return
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function load(): Promise<void> {
    if (skipSystemPermissions) {
      const apps = await remote.listAppPermissions()
      if (disposed) return
      if (apps.ok) {
        commit({ permissions: snapshot.permissions, apps: apps.value, error: null })
      } else {
        warn('computer-use: reading app permissions failed', apps.error)
        commit({ permissions: snapshot.permissions, apps: snapshot.apps, error: apps.error.code })
      }
      return
    }
    // 两项同时查：一项读不到不能拖住另一项，没有依赖关系。
    const [system, apps] = await Promise.all([
      remote.systemPermissions(),
      remote.listAppPermissions(),
    ])
    if (disposed) return

    let permissions = unknownPermissions()
    let error: string | null = null
    if (system.ok) {
      permissions = permissionsFrom(system.value)
    } else {
      // 系统权限读失败：三项一律 unknown。没读到不等于没授权，不能显示成「未授权」。
      error = system.error.code
      warn('computer-use: reading system permissions failed', system.error)
    }

    // 名单读不到时保留原样，不动这一块；系统权限的错误优先留在快照里。
    let appList: readonly AppPermission[] = snapshot.apps
    if (apps.ok) {
      appList = apps.value
    } else {
      error ??= apps.error.code
      warn('computer-use: reading app permissions failed', apps.error)
    }

    commit({ permissions, apps: appList, error })
  }

  async function refreshPermissions(): Promise<void> {
    if (skipSystemPermissions) return
    const system = await remote.systemPermissions()
    if (disposed) return
    if (system.ok) {
      commit({ permissions: permissionsFrom(system.value), apps: snapshot.apps, error: null })
      return
    }
    // 重新可见时的失败保留已读到的状态：用户只是切了个窗口，不能把「已授权」临时抹成未知。
    warn('computer-use: refreshing system permissions failed', system.error)
    commit({ permissions: snapshot.permissions, apps: snapshot.apps, error: system.error.code })
  }

  async function requestPermission(kind: PermissionKind): Promise<void> {
    const result = await remote.requestPermission({ kind })
    if (disposed) return
    if (!result.ok) {
      warn(`computer-use: requesting ${kind} failed`, result.error)
      commit({ permissions: snapshot.permissions, apps: snapshot.apps, error: result.error.code })
      return
    }
    track('permission.request', { kind, granted: result.value.granted })
    // 只改这一项，其余两项保留当前值：申请一种权限不该重置另外两种的显示。
    commit({
      permissions: {
        ...snapshot.permissions,
        [kind]: result.value.granted ? 'granted' : 'denied',
      },
      apps: snapshot.apps,
      error: null,
    })
  }

  async function revokeApp(bundleId: string): Promise<void> {
    const result = await remote.revokeAppPermission({ bundleId })
    if (disposed) return
    if (!result.ok) {
      warn(`computer-use: removing ${bundleId} failed`, result.error)
      commit({ permissions: snapshot.permissions, apps: snapshot.apps, error: result.error.code })
      return
    }
    track('app.revoke')
    // 用宿主返回的完整名单替换：宿主可能同时清理了别的条目，本地删掉这一条就对不上了。
    commit({ permissions: snapshot.permissions, apps: result.value, error: null })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    load,
    refreshPermissions,
    requestPermission,
    revokeApp,
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
