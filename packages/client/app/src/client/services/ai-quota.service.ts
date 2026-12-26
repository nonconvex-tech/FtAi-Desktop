/**
 * AI 额度查询：当前登录用户在本额度周期内的发放量、实时余额与调用次数，以及额度的消耗与到账记录。
 *
 * 请求由宿主插件 ftai-account 以登录身份发出（令牌不出宿主）；响应形状的校验在 `ai-quota-usage.ts` 与 `credit-records.ts`，
 * 这里只把宿主的失败归成页面要的两类。
 */
import { AiQuotaError, parseAiQuotaUsage, type AiQuotaUsage } from "@/services/ai-quota-usage";
import { accountHost } from "@/services/account-host";
import { parseCreditOverview, parseCreditRecords, type CreditOverview, type CreditRecordsPage } from "@/services/credit-records";
import { AccountRemoteError } from "@/services/auth.service";
import type { CreditOverviewQuery, CreditRecordsQuery } from "@/types/host/ftai-account";

/** 调用方主动取消要原样抛出，否则页面会把「切走页面」显示成查询失败。 */
async function read<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AiQuotaError(error instanceof AccountRemoteError && error.code === "signedOut" ? "unauthorized" : "unavailable");
  }
}

/**
 * 读取当前登录用户的额度用量。
 *
 * 归属主体由登录态决定，不接受任何可改变归属的入参；每次进入页面或手动刷新都取实时值。
 */
export async function fetchAiQuotaUsage(signal?: AbortSignal): Promise<AiQuotaUsage> {
  return parseAiQuotaUsage(await read(accountHost.quota(signal), signal));
}

/** 读取当前登录用户的一页额度记录，按时间倒序。 */
export async function fetchCreditRecords(query: CreditRecordsQuery, signal?: AbortSignal): Promise<CreditRecordsPage> {
  return parseCreditRecords(await read(accountHost.creditRecords(query, signal), signal));
}

/** 读取当前登录用户一段时间内的消耗合计。 */
export async function fetchCreditOverview(query: CreditOverviewQuery, signal?: AbortSignal): Promise<CreditOverview> {
  return parseCreditOverview(await read(accountHost.creditOverview(query, signal), signal));
}
