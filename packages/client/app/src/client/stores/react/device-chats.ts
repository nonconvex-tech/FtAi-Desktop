import { needsVerification } from '@/lib/remote-device-status'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import type { ReactApplication } from './application'
import type { ReactShell } from './shell'

/**
 * 去一台远程设备上对话。设备页、接入向导与输入框上方的设备选择器共用：「进入某台设备」一律落到它的对话上，不停在本机的草稿。
 */

/** 展开侧栏，切到「按设备」并滚到这台设备。 */
function revealDevice(shell: ReactShell, serverId: string) {
  if (!shell.layout.store.getState().open) shell.layout.setOpen(true)
  shell.sidebar.revealDevice(serverId)
}

/** 打开这台设备上最近的一条对话，没有时新建一条；侧栏定位到它。 */
export function openDeviceChat(app: ReactApplication, shell: ReactShell, serverId: string) {
  const { sessions } = app.workspace.store.getState()
  // visibleIds 已去掉草稿、归档与不列出的会话，但置顶的排在前面，这里要的是最近更新的
  const latest = app.workspace.visibleIds()
    .map(id => sessions.get(id)!)
    .filter(session => session.device === serverId && !session.ephemeralKind)
    .reduce<{ id: string; updatedAt: number } | null>((found, session) => found && found.updatedAt >= session.updatedAt ? found : session, null)
  const opened = latest ? app.chatNavigation.openSession(latest.id) : shell.sidebar.newChat(null, serverId)
  if (opened) revealDevice(shell, serverId)
}

/**
 * 在刚接入的设备上新建一条对话，并让侧栏里看得见它。「按项目」里只有项目与对话，刚接入的设备两样都没有时换成「按设备」；
 * 已经有项目的看得见，不改用户选的组织方式。
 */
export function startDeviceChat(app: ReactApplication, shell: ReactShell, serverId: string) {
  if (!shell.sidebar.newChat(null, serverId)) return
  const { organization } = shell.sidebar.store.getState(),
    listed = app.workspace.store.getState().projects.some(project => project.device === serverId)
  if (organization === 'device' || (organization === 'project' && !listed)) revealDevice(shell, serverId)
  else if (!shell.layout.store.getState().open) shell.layout.setOpen(true)
}

/** 用户点「重新连接」：身份没核对上的重连多少次都一样，打开确认框；其余重连。侧栏与「设备」页共用。 */
export function reconnectDevice(app: ReactApplication, shell: ReactShell, serverId: string) {
  const device = app.remoteDevices?.store.getState().devices.find(device => device.serverId === serverId)
  if (device && needsVerification(device.status)) shell.sidebar.openPairing(serverId)
  else app.remoteDevices?.retry(serverId)
}

/** 去处理一台没连上的设备：等配对的重新打开验证码，身份没核对上的打开确认框，其余去「设备」页看原因、重连；没有那一页时在侧栏里定位到它。 */
export function resolveDevice(shell: ReactShell, device: RemoteDeviceState) {
  if (device.status.kind === 'pairing' || needsVerification(device.status)) shell.sidebar.openPairing(device.serverId)
  else if (!shell.openView('remote-control')) revealDevice(shell, device.serverId)
}
