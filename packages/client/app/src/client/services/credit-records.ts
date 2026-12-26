/**
 * 额度记录响应的形状定义与校验，请求在 `ai-quota.service.ts`。
 *
 * 金额、时间与方向缺失或不合法时整页判为不可用：猜一个看上去正常的数字比报错更差。模型、渠道、类型这些说明性字段
 * 认不出时只留空，服务端新增一种类型不该让旧版本整页打不开。
 */
import Decimal from "decimal.js";
import { isRecord } from "@/lib/utils";
import { AiQuotaError } from "@/services/ai-quota-usage";
import type { CreditSource } from "@/types/host/ftai-account";

const CREDIT_SOURCES = ["desktop", "platform", "api_key"] as const satisfies readonly CreditSource[];
const CREDIT_GROUPS = ["package", "reward", "addon"] as const;
const CREDIT_INCOME_TYPES = [
  "monthly_free",
  "subscription",
  "promo_bonus",
  "upgrade_delta",
  "ops_grant",
  "gift_lump_sum",
  "addon_purchase",
] as const;

export type CreditGroup = (typeof CREDIT_GROUPS)[number];
export type CreditIncomeType = (typeof CREDIT_INCOME_TYPES)[number];

interface CreditRecordBase {
  /** 服务端给的行标识，全部记录里唯一。 */
  id: string;
  occurredAt: Date;
  /** 消耗为负，到账为正。 */
  credits: Decimal;
}

export interface CreditExpense extends CreditRecordBase {
  direction: "expense";
  model: string | null;
  source: CreditSource | null;
  apiKeyName: string | null;
  /** 产生这次消耗的定时任务或对话。 */
  subject: { kind: "schedule" | "chat"; name: string } | null;
  requestId: string | null;
  inputTokens: number | null;
  /** 已包含在 `inputTokens` 里。 */
  cachedInputTokens: number | null;
  outputTokens: number | null;
  /** 从各类额度里各扣了多少；服务端没给时为空。 */
  deductions: { group: CreditGroup; credits: Decimal }[];
}

export interface CreditIncome extends CreditRecordBase {
  direction: "income";
  type: CreditIncomeType | null;
  group: CreditGroup | null;
  /** 这笔到账现在还剩多少；过期或作废后为零。 */
  available: Decimal | null;
  expiresAt: Date | null;
}

export type CreditRecord = CreditExpense | CreditIncome;

export interface CreditRecordsPage {
  records: CreditRecord[];
  /** 符合条件的总条数，不只这一页。 */
  total: number;
}

function credits(value: unknown): Decimal {
  if (typeof value !== "string") throw new AiQuotaError("unavailable");
  let result: Decimal;
  try {
    result = new Decimal(value);
  } catch {
    throw new AiQuotaError("unavailable");
  }
  if (!result.isFinite()) throw new AiQuotaError("unavailable");
  return result;
}

function date(value: unknown): Date {
  const result = typeof value === "string" ? new Date(value) : null;
  if (!result || Number.isNaN(result.getTime())) throw new AiQuotaError("unavailable");
  return result;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const known = <T extends string>(values: readonly T[], value: unknown) => values.find((item) => item === value) ?? null;

function subject(value: Record<string, unknown>): CreditExpense["subject"] {
  const schedule = text(value.schedule_name),
    chat = text(value.chat_title);
  if (schedule) return { kind: "schedule", name: schedule };
  return chat ? { kind: "chat", name: chat } : null;
}

/** 认不出的分组略去：明细只作说明，合计以这一笔的金额为准。 */
function deductions(value: unknown): CreditExpense["deductions"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const group = isRecord(item) ? known(CREDIT_GROUPS, item.credit_group) : null;
    return group ? [{ group, credits: credits(item.credits) }] : [];
  });
}

function parseRecord(value: unknown): CreditRecord {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) throw new AiQuotaError("unavailable");
  const base = { id: value.id, occurredAt: date(value.occurred_at), credits: credits(value.credits) };
  switch (value.direction) {
    case "expense":
      return {
        ...base,
        direction: "expense",
        model: text(value.model),
        source: known(CREDIT_SOURCES, value.source),
        apiKeyName: isRecord(value.api_key) ? text(value.api_key.name) : null,
        subject: subject(value),
        requestId: text(value.request_id),
        inputTokens: count(value.input_tokens),
        cachedInputTokens: count(value.cached_input_tokens),
        outputTokens: count(value.output_tokens),
        deductions: deductions(value.deduction_breakdown),
      };
    case "income":
      return {
        ...base,
        direction: "income",
        type: known(CREDIT_INCOME_TYPES, value.income_type),
        group: known(CREDIT_GROUPS, value.credit_group),
        available: value.available_credits == null ? null : credits(value.available_credits),
        expiresAt: value.expires_at == null ? null : date(value.expires_at),
      };
    default:
      throw new AiQuotaError("unavailable");
  }
}

export function parseCreditRecords(payload: unknown): CreditRecordsPage {
  if (!isRecord(payload) || !Array.isArray(payload.list)) throw new AiQuotaError("unavailable");
  const total = count(payload.total);
  if (total === null) throw new AiQuotaError("unavailable");
  return { records: payload.list.map(parseRecord), total };
}

/** 一段时间内的消耗合计。 */
export interface CreditOverview {
  credits: Decimal;
  requests: number;
}

export function parseCreditOverview(payload: unknown): CreditOverview {
  const summary = isRecord(payload) && isRecord(payload.summary) ? payload.summary : null,
    requests = summary && count(summary.requests);
  if (!summary || requests === null) throw new AiQuotaError("unavailable");
  return { credits: credits(summary.credits), requests };
}
