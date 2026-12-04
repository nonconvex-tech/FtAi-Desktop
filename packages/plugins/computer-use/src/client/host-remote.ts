/**
 * Rust 核心命名空间 `ftaiComputerUse` 的调用端口。
 *
 * 方法由 Rust 侧用 `ftai_remote` 注册（`apps/rust-host/plugins/computer-use/src/lib.rs`），
 * 不生成 `lib/remote.d.ts`，所以这里手写界面一半用的类型。方法名与按名字的参数由应用的桥
 * （`services/rust/plugin-remote.rust.ts` 的 `CORE_NAMESPACES`）折成宿主协议，载荷形状必须与
 * Rust 一侧的 `json!` 字段一致。
 */
import type { RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'
import type {
  ComputerUseCursorSetting,
  ComputerUseFocusWindowParams,
  ComputerUseFrameItem,
  ComputerUseFramesParams,
  ComputerUseInUse,
  ComputerUseViewCard,
  ComputerUseViewsParams,
} from './host-types.ts'

// 托盘的占用类型由 Rust 一侧生成，从这里转出，界面一半的其他文件照旧从本文件引用。
export type { ComputerUseInUse, ComputerUseUsedApp } from './host-types.ts'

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
  /**
   * 托盘用的占用：每个在用电脑的对话一项，带它在用的应用；对话与应用都按最近使用排，最近的在前。
   * 先推当前状态（没有对话在用电脑时为空数组），之后变化时推。不带参数。
   */
  busy(signal?: AbortSignal): RemoteStream<ComputerUseInUse[]>
  /**
   * 停止这个对话的电脑操控：释放它占着的全部窗口，取消进行中的电脑操控调用，这一轮之后的电脑操控调用都拒绝；
   * 这一轮本身继续。别的对话不受影响。
   * 这个对话没在用电脑时什么也不做。
   */
  stop(params: { sessionId: string }): Promise<RemoteResult<null>>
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
  /**
   * 画中画：这个会话的卡片（每个被本轮操作过的窗口一张）。先推当前的整组，之后有增减或字段变化时整组推。
   * 参数与元素的类型由 Rust 一侧生成（`host-types.ts`）。
   */
  views(params: ComputerUseViewsParams, signal?: AbortSignal): RemoteStream<ComputerUseViewCard[]>
  /**
   * 画中画：一个窗口的画面。第一条是解码配置，之后每条一帧（H.264，base64）；中止 `signal` 就停止取流。
   * 窗口关掉时流正常结束；取流失败以错误码 `view_unavailable` 结束；不是这个会话卡片里的窗口以 `unknown_window` 拒绝。
   */
  frames(params: ComputerUseFramesParams, signal?: AbortSignal): RemoteStream<ComputerUseFrameItem>
  /** 画中画：用户点画面，把那个应用连同窗口切到前台。不是这个会话卡片里的窗口以 `unknown_window` 失败。 */
  focusWindow(params: ComputerUseFocusWindowParams): Promise<RemoteResult<null>>
  /** 「在屏幕上显示操控光标」开关（存在宿主一侧，默认开）。 */
  cursorSetting(): Promise<RemoteResult<ComputerUseCursorSetting>>
  /** 改开关，返回写入后的值；关掉时已显示的光标立刻隐藏。写不进去以 `setting_not_saved` 失败。 */
  setCursorSetting(params: ComputerUseCursorSetting): Promise<RemoteResult<ComputerUseCursorSetting>>
}
