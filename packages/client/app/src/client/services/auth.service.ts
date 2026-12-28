import type { AccountState } from "@/types/host/ftai-account"
import type { User } from "@/types"

/**
 * 浏览器登录的进展：等用户在浏览器里登录 → 收到回跳、正在校验 → 结果。
 * 校验没通过（`failed`）或账号服务不可达（`unreachable`）后，同一轮仍接受浏览器的重试回跳。
 */
export type SignInPhase = "waiting" | "verifying" | "succeeded" | "failed" | "keyring-failed" | "unreachable" | "cancelled" | "expired"

/** 模型清单最近一次拉取失败的原因；`message` 是服务端给出的原因，可能为空。 */
export interface ModelsFailure {
  code: "signed-out" | "unreachable" | "rejected" | "invalid-response"
  message: string
}

/** 宿主推送的账号状态，每次变化推一份完整快照。 */
export interface AccountSnapshot {
  /** 已登录用户；null 为未登录，或保存的令牌失效、从没核对过。 */
  user: User | null
  /** 当前主体是否为内部主体（如公司内部环境）。 */
  internal: boolean
  /** 用户资料是上次核对到的：这次还没能和账号服务核对，宿主会接着试。 */
  stale: boolean
  /** 最近一次浏览器登录；没有发起过时为 null。 */
  signIn: { id: string; phase: SignInPhase } | null
  modelsFailure: ModelsFailure | null
}

export interface SwitchCompanyParams {
  /** 目标公司 id；null 表示切回个人模式。 */
  companyId: string | null
}

/**
 * - `signedOut`：需要登录的操作在未登录时调用；
 * - `unreachable`：账号服务或 FTAI 服务端不可达、超时；
 * - `rejected`：服务端拒绝，`serverMessage` 是它给出的原因（可能为空）；
 * - `invalidResponse`：服务端响应不是约定的形状；
 * - `failed`：其余失败（连接断开等），`serverMessage` 为空。
 */
export type AccountRemoteErrorCode =
  | "signedOut"
  | "unreachable"
  | "rejected"
  | "invalidResponse"
  | "keyringFailed"
  | "failed"

/** 宿主插件 ftai-account 的失败；两个宿主的错误码相同（`ftai-account/*`），由 {@link accountError} 翻译。 */
export class AccountRemoteError extends Error {
  constructor(readonly code: AccountRemoteErrorCode, readonly serverMessage = "") {
    super(serverMessage ? `${code}: ${serverMessage}` : code)
    this.name = "AccountRemoteError"
  }
}

const ACCOUNT_CODES: Record<string, AccountRemoteErrorCode> = {
  "ftai-account/signed-out": "signedOut",
  "ftai-account/unreachable": "unreachable",
  "ftai-account/rejected": "rejected",
  "ftai-account/invalid-response": "invalidResponse",
  "ftai-account/keyring-failed": "keyringFailed",
}

/**
 * 宿主的错误码与 details 翻成 {@link AccountRemoteError}。其余的码（如 Rust 宿主连接断开）都归为 `failed`。
 */
export function accountError(code: string, details: unknown): AccountRemoteError {
  const mapped = ACCOUNT_CODES[code] ?? "failed"
  const message = (details as { message?: unknown } | undefined)?.message
  return new AccountRemoteError(mapped, mapped === "rejected" && typeof message === "string" ? message : "")
}

/** 宿主推来的账号状态翻成界面的快照（两个宿主的状态形状相同）。 */
export function accountSnapshot(state: AccountState): AccountSnapshot {
  return {
    user: state.session?.user ?? null,
    internal: state.session?.internal ?? false,
    stale: state.stale,
    signIn: state.signIn,
    modelsFailure: state.modelsFailure,
  }
}

/**
 * 账号：登录态由宿主保管并推送，界面发起登录、切换主体、修改签名与退出。
 * 失败抛 {@link AccountRemoteError}，由调用方翻译。
 */
export interface AuthService {
  /** 订阅账号状态：先收到当前快照，之后每次变化收到一份。返回取消订阅。 */
  onAccountChanged(handler: (snapshot: AccountSnapshot) => void): () => void
  /** 开启新一轮浏览器登录；界面在系统浏览器里打开返回的地址，进展经 {@link onAccountChanged} 推送。 */
  startSignIn(theme: "dark" | "light"): Promise<{ id: string; loginUrl: string }>
  cancelSignIn(id: string): Promise<void>
  switchCompany(params: SwitchCompanyParams): Promise<User>
  updateSignature(signature: string): Promise<void>
  logout(): Promise<void>
}
