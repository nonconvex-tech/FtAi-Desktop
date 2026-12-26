/**
 * 以登录身份经 Rust 宿主的核心插件 ftai-account 办的事：额度与额度记录、登录主体套餐、业务埋点（令牌不出宿主）。
 * 失败抛 `AccountRemoteError`（auth.service.ts）。
 */
import { ftaiAccount } from "./rust/account.rust";

type AccountHost = Pick<typeof ftaiAccount, "quota" | "creditRecords" | "creditOverview" | "subjectPlans" | "track">;

export const accountHost: AccountHost = ftaiAccount;

/** 独立于登录埋点，只传事件名。开发版可以读写本机的选择，但不请求记录事件。 */
export const activityService = {
  activityEnabled: ftaiAccount.activityEnabled,
  setActivityEnabled: ftaiAccount.setActivityEnabled,
  recordActivity: import.meta.env.DEV ? async () => true : ftaiAccount.recordActivity,
  foregroundInteraction: () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus() && navigator.userActivation?.isActive === true,
};
export type ActivityService = typeof activityService;
