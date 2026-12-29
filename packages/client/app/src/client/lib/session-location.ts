/**
 * 会话或项目在不在远程设备上。远程设备只放开了对话要用的方法，路径也是
 * 那台设备上的：在远程上时，绑本机的功能一律不用本机的，各处只问这里，不自己判断。
 */
export function onRemoteDevice(item: { device?: string } | null | undefined): boolean {
  return item?.device !== undefined
}

/**
 * 远程会话的功能边界：这里的功能在远程会话里不支持，但保留入口、灰掉，并统一说「{设备} 上的对话暂不支持{功能}」
 * （`chat.remote.unsupported`），用户知道不是坏了。值是功能名的文案键。
 *
 * 表外绑本机的东西分两类，不在这里登记：
 * - 过滤掉的（用户会误用）：`/` 菜单里本机的 Skill，`@` 菜单里本机的能力包、数据源、本机与别的设备上的会话、本机文件；
 * - 收起的（远程会话里没有对应的东西）：文件与预览、Git、工作树、终端、本轮改动、内置浏览器、侧聊、摘要卡、Finder。
 */
export const REMOTE_UNSUPPORTED = {
  attachments: 'chat.remote.features.attachments',
  dataSources: 'chat.remote.features.dataSources',
  pluginTools: 'chat.remote.features.pluginTools',
} as const

export type RemoteUnsupported = keyof typeof REMOTE_UNSUPPORTED

/**
 * 远程设备能不能列目录（同一版宿主也认 `~`）：旧版没有这个方法，添加项目只能填完整路径。没连上时还不知道，为 undefined。
 */
export function remoteListsDirectories(
  device: { status: { kind: string; methods?: readonly string[] } } | undefined,
): boolean | undefined {
  return device?.status.kind === 'ready' ? device.status.methods?.includes('workspace.listDirs') === true : undefined
}

/**
 * 远程被控端是否支持接收附件：新版宿主开放 `session.importRemoteAttachment` 后照常可用，
 * 仅在已就绪但未声明该方法的旧版宿主上视为不支持。
 */
export function remoteSupportsAttachments(
  device: { status: { kind: string; methods?: readonly string[] } } | undefined,
): boolean {
  return !(
    device?.status.kind === 'ready' &&
    !device.status.methods?.includes('session.importRemoteAttachment')
  )
}
