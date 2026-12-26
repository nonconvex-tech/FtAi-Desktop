/** Rust 核心命名空间的调用端口；两框架共用生成载荷与同一应用桥。 */
import type { RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'
import type { PermissionMode, RemoteControlState, RemotePairingAnswer, RemotePairingMode, RemotePeerTools } from './host-types.ts'

export interface RemoteControlRemote {
  watch(signal?: AbortSignal): RemoteStream<RemoteControlState>
  /**
   * 打开、关上「功能与插件」里这一行的开关（命令行的 `ftai remote-control on | off` 也用）；开启时先存下带来的配对方式。
   * 只在本机的宿主协议上。
   */
  turnOn(pairing: RemotePairingMode): Promise<RemoteResult<void>>
  turnOff(): Promise<RemoteResult<void>>
  setPairing(pairing: RemotePairingMode): Promise<RemoteResult<void>>
  setPermissionMode(mode: PermissionMode): Promise<RemoteResult<void>>
  /** 输入的验证码，或 null 表示拒绝；由宿主比对，请求已结束时回 `gone`。 */
  respondPairing(requestId: string, code: string | null): Promise<RemoteResult<RemotePairingAnswer>>
  revokeDevice(deviceId: string): Promise<RemoteResult<void>>
  /** 主动断开某条活跃连接（不撤销永久配对）。 */
  disconnectConnection(connectionId: number): Promise<RemoteResult<boolean>>
  entryCode(): Promise<RemoteResult<string>>
  /** 共享给被控设备的本机能力：能力清单、各设备的授权与最近的调用。 */
  watchPeerTools(signal?: AbortSignal): RemoteStream<RemotePeerTools>
  /** 打开要对方正连着；关闭随时可以，正在执行的调用当场停下。 */
  setPeerShare(serverId: string, capabilityId: string, enabled: boolean): Promise<RemoteResult<void>>
}
