import type { RemoteDeviceState } from '@/services/remote-devices.service'
import { REMOTE_UNSUPPORTED, remoteSupportsAttachments, type RemoteUnsupported } from '@/lib/session-location'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { useSessionValue } from './useSession'
import { useRemoteDevicesState } from './useSessionStates'

/** 远程会话所在的设备（随连接状态重渲染）；本机会话或设备已撤掉时为 undefined。 */
export function useRemoteDevice(session: { device?: string } | null | undefined): RemoteDeviceState | undefined {
  const app = useApplication()
  return useRemoteDevicesState(app, (state) =>
    session?.device === undefined ? undefined : state.devices.find((device) => device.serverId === session.device))
}

/** {@link useRemoteDevice}，按会话 id 取。 */
export const useSessionDevice = (sessionId: string) => useRemoteDevice({ device: useSessionValue(sessionId, (session) => session.device) })

/**
 * 设备显示的名字：没起名时用「未命名的设备」。和另一台设备重名时带上编号的末 4 位（「build-01 · a3f9」），
 * 侧栏、顶栏、设备中心与提示里才分得清是哪台；编号是设备的 serverId，稳定且各台不同。
 */
export function deviceDisplayName(
  device: { serverId: string; name: string },
  all: readonly { serverId: string; name: string }[],
  t: Translate
): string {
  return formatDeviceName(device, all.some((other) => isTwin(device, other)), t)
}

export function useDeviceName(device: RemoteDeviceState | undefined): string {
  const { t } = useCoreMessages(), app = useApplication()
  const twin = useRemoteDevicesState(app, (state) =>
    device !== undefined && state.devices.some((other) => isTwin(device, other)))
  return device ? formatDeviceName(device, twin, t) : t('sidebar.remoteDevices.unnamed')
}

type Translate = ReturnType<typeof useCoreMessages>['t']
type NamedDevice = { serverId: string; name: string }

const isTwin = (device: NamedDevice, other: NamedDevice) => other.serverId !== device.serverId && other.name === device.name

function formatDeviceName(device: NamedDevice, twin: boolean, t: Translate): string {
  const name = device.name || t('sidebar.remoteDevices.unnamed')
  return twin ? t('sidebar.remoteDevices.twinName', { device: name, id: device.serverId.slice(-4) }) : name
}

/**
 * 改会话设置没成时的提示，默认说「未能保存」。`device` 是会话所在的远程设备：没连上时改设置送不过去，
 * 统一说设备没响应、设置没生效。
 */
export function useSettingFailure(device?: string): (key?: string) => void {
  const { foundation } = useApplication(), { t } = useCoreMessages(), remote = useRemoteDevice({ device }), name = useDeviceName(remote)
  const offline = device !== undefined && remote?.status.kind !== 'ready'
  return (key = 'shell.preferenceSaveFailed') =>
    foundation.notices.showNotice('error', offline ? t('chat.composer.deviceNotResponding', { device: name }) : t(key))
}

/**
 * 远程会话里不支持的功能怎么说（lib/session-location.ts 的 {@link REMOTE_UNSUPPORTED}）：返回一个函数，
 * 本机会话里返回 null（功能照常可用），远程会话里返回「{设备} 上的对话暂不支持{功能}」。
 *
 * 附件能力按被控端实际声明的方法门控：新版被控端放开了 `session.importRemoteAttachment` 后照常可用，
 * 仅在已就绪但缺少该方法的旧版被控端上提示不支持。
 */
export function useRemoteUnsupported(session: { device?: string } | null | undefined): (feature: RemoteUnsupported) => string | null {
  const { t } = useCoreMessages(), device = useRemoteDevice(session), name = useDeviceName(device)
  const remote = session?.device !== undefined
  return (feature) => {
    if (!remote) return null
    if (feature === 'attachments') {
      return remoteSupportsAttachments(device)
        ? null
        : t('chat.remote.unsupported', { device: name, feature: t(REMOTE_UNSUPPORTED.attachments) })
    }
    return t('chat.remote.unsupported', { device: name, feature: t(REMOTE_UNSUPPORTED[feature]) })
  }
}
