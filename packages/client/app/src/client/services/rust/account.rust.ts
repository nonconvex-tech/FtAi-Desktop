/**
 * FtAi 账号：Rust 宿主的核心插件 ftai-account（宿主协议 `ftaiAccount.*`，apps/rust-host/plugins/ftai-account），方法与 0.12 的
 * remote 一一对应，参数改按名字传。失败翻成 `AccountRemoteError`（auth.service.ts），错误码同 0.12（`ftai-account/*`）。
 */
import type {
  AccountState,
  CreditOverviewQuery,
  CreditRecordsQuery,
  FtaiUser,
  JsonValue,
  SignInStart,
} from "@/types/host/ftai-account";
import { accountError } from "@/services/auth.service";
import { RustHostError, rustRequest, rustWatch } from "./rust-client";

/** 埋点事件的属性：界面净化后只剩标量，宿主原样转发。 */
type TrackingProperties = { [key: string]: string | number | boolean | null };

async function request<T>(method: string, params: unknown = null, signal?: AbortSignal): Promise<T> {
  try {
    return await rustRequest<T>(method, params, signal);
  } catch (error) {
    // 宿主的拒绝翻成同一种错误；中止等原样抛
    if (!(error instanceof RustHostError)) throw error;
    throw accountError(error.code, error.details);
  }
}

export const ftaiAccount = {
  startSignIn: (locale: string, theme: string): Promise<SignInStart> => request("ftaiAccount.startSignIn", { locale, theme }),
  cancelSignIn: (id: string): Promise<void> => request("ftaiAccount.cancelSignIn", { id }),
  switchCompany: (companyId: string | null): Promise<FtaiUser> => request("ftaiAccount.switchCompany", { companyId }),
  updateSignature: (signature: string): Promise<void> => request("ftaiAccount.updateSignature", { signature }),
  signOut: (): Promise<void> => request("ftaiAccount.signOut"),
  /** 重拉模型清单；结果经 `models.watch` 推回，拉取失败记在账号状态的 `modelsFailure` 上。 */
  refreshModels: (manual: boolean): Promise<void> => request("ftaiAccount.refreshModels", { manual }),
  quota: (signal?: AbortSignal): Promise<JsonValue> => request("ftaiAccount.quota", null, signal),
  creditRecords: (query: CreditRecordsQuery, signal?: AbortSignal): Promise<JsonValue> => request("ftaiAccount.creditRecords", query, signal),
  creditOverview: (query: CreditOverviewQuery, signal?: AbortSignal): Promise<JsonValue> => request("ftaiAccount.creditOverview", query, signal),
  subjectPlans: (signal?: AbortSignal): Promise<JsonValue> => request("ftaiAccount.subjectPlans", null, signal),
  /** 仅可参与的桌面端首次未选择时返回 null，不能把 false 当作待询问。 */
  activityEnabled: (): Promise<boolean | null> => request("ftaiAccount.activityEnabled"),
  setActivityEnabled: (enabled: boolean, firstChoice = false): Promise<boolean> => request("ftaiAccount.setActivityEnabled", { enabled, firstChoice }),
  recordActivity: (event: "app_active" | "chat_success"): Promise<boolean> => request("ftaiAccount.recordActivity", { event }),
  /** 宿主立即答复，事件在后台发出，成败不回来。 */
  track: (event: string, properties: TrackingProperties): Promise<void> => request("ftaiAccount.track", { event, properties }),
  /** 常驻订阅账号状态：订阅时（含宿主重启后重订）先推一份当前状态，之后每次变化推一份。返回停止订阅。 */
  watch: (onState: (state: AccountState) => void): (() => void) => rustWatch("ftaiAccount.watch", null, onState),
};
