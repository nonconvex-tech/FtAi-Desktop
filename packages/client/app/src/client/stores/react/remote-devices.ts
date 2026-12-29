import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { DeviceJoin, RemoteDevice, RemoteDeviceState, RemoteJoinEvent, RemoteJoinStart, SavedDevice } from '@/services/remote-devices.service'

export interface RemoteDevicesServices {
  supported(): Promise<boolean>
  available(): Promise<RemoteDevice[]>
  deleteServer(serverId: string): Promise<void>
  /** `loadFailed` 为真时读加过的设备失败了（`devices` 为空不代表没加过）。 */
  onChanged(handler: (devices: readonly RemoteDeviceState[], loadFailed?: boolean) => void): () => void
  /** 重读加过的设备（上一次读失败了）。 */
  reload(): void
  add(device: SavedDevice, join?: DeviceJoin): Promise<void>
  /** 开始添加一台新机器，见 services/rust/remote-devices.ts。 */
  startJoin(): Promise<RemoteJoinStart>
  onJoinEvent(joinId: string, handler: (event: RemoteJoinEvent) => void, signal: AbortSignal): Promise<void>
  remove(serverId: string): Promise<void>
  retry(serverId: string): void
  /** 用户确认了这台设备的身份，接着连。 */
  verify(serverId: string): Promise<void>
  /** 停在这个错误码上的设备都重连（它对应的条件解除了）。 */
  resume(code: string): void
  /** 这个账号能不能用远程控制（管理端的远程开关）；不能用时全部断开、不再列出。 */
  setAvailable(available: boolean): void
}

/** 远程控制在宿主组合里那一行的包名：管理端的远程开关按它判可不可用（apps/rust-host/crates/host/src/lib.rs 的清单）。 */
export const REMOTE_CONTROL_PACKAGE = '@ftai/plugin-remote-control'

/**
 * 远程设备：加过的设备与它们的连接状态，以及「添加远程设备」的候选。
 * 侧栏按它分组，设备中心（远程控制插件的弹层）经内部接口读它。远程设备上的项目与会话不在这里，随会话目录进工作区（带 `device`）。
 *
 * 能不能当控制端由 {@link setAvailable} 告知（应用按管理端的远程开关接线）：之前不连、不探测；能用时探测宿主上有没有远程控制
 * （没组合、停用时没有），不能用时直接当作没有。
 */
export function createRemoteDevices(service: RemoteDevicesServices) {
  const lifetime = createLifetime(error => logger.warn('[react:remote-devices] cleanup failed', error))
  const store = createStore<{
    /** 这台机器能不能当控制端；还没探测完时为 null。 */
    supported: boolean | null
    devices: readonly RemoteDeviceState[]
    /** 读加过的设备失败了：侧栏提示并给重试，此时 `devices` 为空不代表没加过。 */
    loadFailed: boolean
  }>(() => ({ supported: null, devices: [], loadFailed: false }))
  lifetime.add(service.onChanged((devices, loadFailed = false) => { if (!lifetime.disposed) store.setState({ devices, loadFailed }) }))
  // 每次变为可用都重新探测；迟到的探测结果只在仍可用、且是最新一次时采纳
  let probe = 0, available: boolean | null = null
  function setAvailable(value: boolean) {
    if (lifetime.disposed || value === available) return
    available = value
    service.setAvailable(value)
    const token = ++probe
    if (!value) { store.setState({ supported: false }); return }
    void service.supported()
      .then(supported => { if (!lifetime.disposed && token === probe) store.setState({ supported }) })
      .catch(error => { logger.warn('[react:remote-devices] probe failed', error); if (!lifetime.disposed && token === probe) store.setState({ supported: false }) })
  }
  return {
    store,
    setAvailable,
    /** 「添加远程设备」的候选：同账号登记的、不是这台机器也还没加过的。 */
    async candidates(): Promise<RemoteDevice[]> {
      const added = new Set(store.getState().devices.map(device => device.serverId))
      return (await service.available()).filter(device => !device.current && !added.has(device.serverId))
    },
    add(device: RemoteDevice) { return service.add({ serverId: device.serverId, name: device.name, os: device.os, appVersion: device.appVersion }) },
    startJoin() { return service.startJoin() },
    onJoinEvent(joinId: string, handler: (event: RemoteJoinEvent) => void, signal: AbortSignal) { return service.onJoinEvent(joinId, handler, signal) },
    /**
     * 把刚用添加码接进来的那台加进来（加过的带着这次添加重连）。名字、系统与版本取设备列表里的；一时取不到时用它自报的机器名，
     * 系统按 Linux（添加码只给 Linux 服务器用）。
     */
    async addJoined(serverId: string, name: string, join: DeviceJoin) {
      const listed = await service.available().then(devices => devices.find(device => device.serverId === serverId)).catch(() => undefined)
      await service.add({ serverId, name: listed?.name || name, os: listed?.os || 'linux', appVersion: listed?.appVersion }, join)
    },
    remove(serverId: string) { return service.remove(serverId) },
    deleteServer(serverId: string) { return service.deleteServer(serverId) },
    retry(serverId: string) { service.retry(serverId) },
    verify(serverId: string) { return service.verify(serverId) },
    reload() { if (!lifetime.disposed) service.reload() },
    /** 这台电脑登录了：因为没登录停下的设备重连。 */
    signedIn() { if (!lifetime.disposed) service.resume('signed-out') },
    /** 设备的显示名；撤掉了或还没读出时为 undefined。 */
    nameOf(serverId: string) { return store.getState().devices.find(device => device.serverId === serverId)?.name },
    dispose() { lifetime.dispose() },
  }
}

export type ReactRemoteDevices = ReturnType<typeof createRemoteDevices>
