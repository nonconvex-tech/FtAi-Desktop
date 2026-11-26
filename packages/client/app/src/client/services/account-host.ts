/**
 * 以登录身份经 Rust 宿主的核心插件 ftai-account 办的事：额度、登录主体套餐、业务埋点（令牌不出宿主）。
 * 失败抛 `AccountRemoteError`（auth.service.ts）。
 */
import { ftaiAccount } from "./rust/account.rust";

type AccountHost = Pick<typeof ftaiAccount, "quota" | "subjectPlans" | "track">;

export const accountHost: AccountHost = ftaiAccount;
