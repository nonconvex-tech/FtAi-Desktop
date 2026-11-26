import { useStore } from 'zustand'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import { REMOTE_UNSUPPORTED, type RemoteUnsupported } from '@/lib/session-location'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { NO_REMOTE_DEVICES } from './useSessionStates'

/** 远程会话所在的设备（随连接状态重渲染）；本机会话或设备已撤掉时为 undefined。 */
export function useRemoteDevice(session: { device?: string } | null | undefined): RemoteDeviceState | undefined {
  const app = useApplication()
  return useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) =>
    session?.device === undefined ? undefined : state.devices.find((device) => device.serverId === session.device))
}

/**
 * 设备显示的名字：没起名时用「未命名的设备」。和另一台加过的设备重名时带上编号的末 4 位（「build-01 · a3f9」），
 * 侧栏、顶栏与提示里才分得清是哪台；编号是设备的 serverId，稳定且各台不同。
 */
export function useDeviceName(device: RemoteDeviceState | undefined): string {
  const { t } = useCoreMessages(), app = useApplication()
  const twin = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) =>
    device !== undefined && state.devices.some((other) => other.serverId !== device.serverId && other.name === device.name))
  const name = device?.name || t('sidebar.remoteDevices.unnamed')
  return twin && device ? t('sidebar.remoteDevices.twinName', { device: name, id: device.serverId.slice(-4) }) : name
}

/**
 * 远程会话里不支持的功能怎么说（lib/session-location.ts 的 {@link REMOTE_UNSUPPORTED}）：返回一个函数，
 * 本机会话里返回 null（功能照常可用），远程会话里返回「{设备} 上的对话暂不支持{功能}」。
 */
export function useRemoteUnsupported(session: { device?: string } | null | undefined): (feature: RemoteUnsupported) => string | null {
  const { t } = useCoreMessages(), device = useRemoteDevice(session), name = useDeviceName(device)
  const remote = session?.device !== undefined
  return (feature) => remote ? t('chat.remote.unsupported', { device: name, feature: t(REMOTE_UNSUPPORTED[feature]) }) : null
}
