/**
 * Rust 核心命名空间 `ftaiComputerUse` 的调用端口。
 *
 * 方法由 Rust 侧用 `ftai_remote` 注册（`apps/rust-host/plugins/computer-use/src/lib.rs`），
 * 不生成 `lib/remote.d.ts`，所以这里手写界面一半用的类型。方法名与按名字的参数由应用的桥
 * （`services/rust/plugin-remote.rust.ts` 的 `CORE_NAMESPACES`）折成宿主协议，载荷形状必须与
 * Rust 一侧的 `json!` 字段一致。
 */
import type { RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'

/** 三项系统权限的种类；值与宿主协议的 camelCase 入参一致。 */
export type PermissionKind = 'accessibility' | 'screenRecording' | 'inputMonitoring'

/** 三项系统权限的当前状态（宿主 `systemPermissions` 的返回）。 */
export interface SystemPermissions {
  accessibility: boolean
  screenRecording: boolean
  inputMonitoring: boolean
}

/** 「始终允许的应用」名单里的一项（宿主 `listAppPermissions` 的返回）。 */
export interface AppPermission {
  /** 应用的包名，移除时用它定位。 */
  bundleId: string
  /** 本地化的显示名。 */
  name: string
}

/** 申请一项系统权限的结果（宿主 `requestPermission` 的返回）。 */
export interface RequestPermissionResult {
  /** 第一次申请，系统弹出了授权框。 */
  prompted: boolean
  /** 已经申请过，打开了系统设置的对应页。 */
  openedSettings: boolean
  /** 申请之后这一项是否已授权。 */
  granted: boolean
}

/** 本对话已允许的一个应用（宿主 `watchSessionGrants` 推来的列表元素）。 */
export interface SessionGrant {
  /** 应用的包名，撤销时用它定位，悬停时显示。 */
  bundleId: string
  /** 应用显示名（与审批卡一致）：授权记录里存的名字，没有时取插件认得的，再没有时是包名。 */
  name: string
}

export interface ComputerUseHostRemote {
  listAppPermissions(): Promise<RemoteResult<AppPermission[]>>
  /** 返回移除后的完整名单，调用方用它替换本地列表。 */
  revokeAppPermission(params: { bundleId: string }): Promise<RemoteResult<AppPermission[]>>
  systemPermissions(): Promise<RemoteResult<SystemPermissions>>
  requestPermission(params: { kind: PermissionKind }): Promise<RemoteResult<RequestPermissionResult>>
  /**
   * 本对话已允许的应用，按授权时间排序，不含「始终允许」名单里的。先推当前列表；之后本对话的授权、撤销或「始终允许」
   * 名单变化时宿主重算，列表变了才推。
   */
  watchSessionGrants(params: { sessionId: string }, signal?: AbortSignal): RemoteStream<SessionGrant[]>
  /**
   * 撤销本对话授权：没有这条授权也成功。会话写不进去时失败，错误码 `session_not_writable`；别的写入失败是
   * `revoke_failed`。失败时授权仍然有效。
   */
  revokeSessionGrant(params: { sessionId: string; bundleId: string }): Promise<RemoteResult<null>>
}
