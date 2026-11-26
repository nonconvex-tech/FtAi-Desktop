/**
 * AI 额度响应的形状定义与校验。与 `ai-quota.service.ts` 分开是为了让这段纯逻辑可单测：
 * 它处理的是不可信的服务端输入，而请求侧要拖进登录态与 i18n 依赖。
 *
 * 服务端只下发 Credits（展示单位）与周期口径，不下发内部账本金额与费率，因此这里
 * 也不做任何换算，只校验形状并保留小数精度，交由界面按语言格式化。
 */
import Decimal from "decimal.js";

/** 额度归属主体。个人套餐、团队付费席位与团队免费成员的周期口径各不相同。 */
export type AiQuotaAccountKind = "individual" | "team_seat" | "team_free";

/** 额度失败原因。服务端非 2xx 只给自然语言 msg，前端按此分类给出本地化提示。 */
export type AiQuotaErrorCode = "unauthorized" | "unavailable";

export class AiQuotaError extends Error {
  readonly code: AiQuotaErrorCode;

  constructor(code: AiQuotaErrorCode) {
    super(code);
    this.name = "AiQuotaError";
    this.code = code;
  }
}

export interface AiQuotaUsage {
  accountKind: AiQuotaAccountKind;
  /** 当前额度周期起点，包含该时刻。 */
  periodStart: Date;
  /** 当前额度周期终点，不包含该时刻；也是额度重置时间。 */
  periodEnd: Date;
  /** 本周期发放的 Credits。 */
  grantedCredits: Decimal;
  /** 实时可用 Credits，已扣除处理中请求的预占。 */
  availableCredits: Decimal;
  /** 本周期已结算且实际消耗额度的模型调用次数。 */
  requestCount: number;
  /** 余额是否仍大于零。是否允许调用由服务端实际预占结果决定，此处仅用于展示。 */
  exhausted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredCredits(record: Record<string, unknown>, key: string): Decimal {
  const value = record[key];
  if (typeof value !== "string") throw new AiQuotaError("unavailable");
  try {
    const credits = new Decimal(value);
    if (!credits.isFinite() || credits.isNegative()) throw new Error("out of range");
    return credits;
  } catch {
    throw new AiQuotaError("unavailable");
  }
}

function requiredDate(record: Record<string, unknown>, key: string): Date {
  const value = record[key];
  if (typeof value !== "string") throw new AiQuotaError("unavailable");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AiQuotaError("unavailable");
  return date;
}

function isAccountKind(value: unknown): value is AiQuotaAccountKind {
  return value === "individual" || value === "team_seat" || value === "team_free";
}

/**
 * 校验并转换服务端响应。任何字段缺失、类型不符或取值越界都判为不可用，
 * 而不是改用默认值继续呈现：额度是钱，猜一个看上去正常的数字比报错更差。
 */
export function parseAiQuotaUsage(payload: unknown): AiQuotaUsage {
  if (!isRecord(payload)) throw new AiQuotaError("unavailable");
  const { account_kind: accountKind, window, summary } = payload;
  if (!isAccountKind(accountKind) || !isRecord(window) || !isRecord(summary)) {
    throw new AiQuotaError("unavailable");
  }
  const requestCount = summary.request_count;
  if (typeof requestCount !== "number" || !Number.isSafeInteger(requestCount) || requestCount < 0) {
    throw new AiQuotaError("unavailable");
  }
  return {
    accountKind,
    periodStart: requiredDate(window, "start_at"),
    periodEnd: requiredDate(window, "end_at"),
    grantedCredits: requiredCredits(summary, "granted_credits"),
    availableCredits: requiredCredits(summary, "available_credits"),
    requestCount,
    // 以 quota_status 为准而非自行比较余额：耗尽判定属于服务端口径。
    exhausted: summary.quota_status === "exhausted",
  };
}
