/**
 * 远程设备的服务接口：这台桌面端当控制端连着的同账号被控端。实现在 services/rust/remote-devices.ts。
 */
export type { DeviceJoin, RemoteDevice, RemoteDeviceState, RemoteDeviceStatus, SavedDevice } from "./rust/remote-devices";
export type { RemoteHostInfo, RemoteJoinEvent, RemoteJoinKey, RemoteJoinStart } from "@/types/host/remote-control";

/**
 * 添加新机器（「添加新的 Linux 服务器」）没成的原因：`signedOut` 这台电脑没登录，`unreachable` 连不上账号服务，
 * `offline` 登录确认了但新机器迟迟没上线，其余归为 `failed`。
 */
export type RemoteJoinErrorCode = "signedOut" | "unreachable" | "offline" | "failed";

export class RemoteJoinError extends Error {
  constructor(readonly code: RemoteJoinErrorCode) {
    super(code);
    this.name = "RemoteJoinError";
  }
}
