// 由 Rust 宿主 ftai-plugin-ftai-account 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-ftai-account --test typescript

/**
 * 账号状态，经 `watch` 推给界面；每次变化推一份完整快照。
 */
export type AccountState = { session: AccountSession | null, 
/**
 * 登录者的资料是上次核对到的：这次还没能和账号服务核对，后台会接着试。
 */
stale: boolean, signIn: SignInState | null, modelsFailure: ModelsFailure | null, };

/**
 * 推给界面的登录会话：不含令牌，令牌只留在宿主里。
 */
export type AccountSession = { user: FtaiUser, 
/**
 * 当前主体是否属于特殊组织上下文（供可选扩展与功能门控使用）。
 */
internal: boolean, };

/**
 * 当前登录用户。
 */
export type FtaiUser = { id: string, name: string, email: string, avatar?: string, signature: string | null, 
/**
 * 当前主体；null 表示个人模式。
 */
activeCompanyId: string | null, availableCompanies: Array<FtaiCompany>, };

/**
 * 用户可切换的登录主体（公司）。后端把 i64 序列化为字符串，内部公司是 `"0"`。
 */
export type FtaiCompany = { id: string, name: string, avatar?: string, };

/**
 * 模型清单最近一次拉取失败的原因。
 */
export type ModelsFailure = { code: ModelsFailureCode, 
/**
 * 服务端给出的原因，可能为空。
 */
message: string, };

/**
 * 模型清单拉取失败的原因码。
 */
export type ModelsFailureCode = "signed-out" | "unreachable" | "rejected" | "invalid-response";

export type SignInState = { id: string, phase: SignInPhase, };

/**
 * 一次浏览器登录的进展。校验没通过（`failed`）或账号服务不可达（`unreachable`）后，同一轮仍接受浏览器的重试回跳。
 */
export type SignInPhase = "waiting" | "verifying" | "succeeded" | "failed" | "keyring-failed" | "unreachable" | "cancelled" | "expired";

/**
 * 查一段时间内的额度消耗合计。
 */
export type CreditOverviewQuery = { 
/**
 * 缺省为全部渠道。
 */
source?: CreditSource, 
/**
 * 起点（含），RFC 3339。
 */
start: string, 
/**
 * 终点（不含），RFC 3339。
 */
end: string, };

/**
 * 消耗额度的渠道。
 */
export type CreditSource = "platform" | "desktop" | "api_key";

/**
 * 查一页额度记录。时间范围必填：服务端的缺省范围随当前时间移动，翻页时会错位。
 */
export type CreditRecordsQuery = { 
/**
 * 缺省为两个方向都要。
 */
direction?: CreditDirection, 
/**
 * 缺省为全部渠道；服务端不接受它与 `Income` 同时给。
 */
source?: CreditSource, 
/**
 * 从 1 开始。
 */
page: number, pageSize: number, 
/**
 * 起点（含），RFC 3339。
 */
start: string, 
/**
 * 终点（不含），RFC 3339。
 */
end: string, };

/**
 * 额度记录的方向。
 */
export type CreditDirection = "income" | "expense";

/**
 * 发起浏览器登录的结果：界面在系统浏览器里打开 `loginUrl`，进展经 `watch` 推送。
 */
export type SignInStart = { id: string, loginUrl: string, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;
