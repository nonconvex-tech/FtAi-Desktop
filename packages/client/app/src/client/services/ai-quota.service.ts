/**
 * AI 额度查询：读取当前登录用户在本额度周期内的发放量、实时余额与调用次数。
 *
 * 请求由宿主插件 ftai-account 以登录身份发出（令牌不出宿主）；响应形状的校验在 `ai-quota-usage.ts`，
 * 这里只把宿主的失败归成页面要的两类。
 */
import { AiQuotaError, parseAiQuotaUsage, type AiQuotaUsage } from "@/services/ai-quota-usage";
import { accountHost } from "@/services/account-host";
import { AccountRemoteError } from "@/services/auth.service";

/**
 * 读取当前登录用户的额度用量。
 *
 * 归属主体由登录态决定，不接受任何可改变归属的入参；每次进入页面或手动刷新都取实时值。
 */
export async function fetchAiQuotaUsage(signal?: AbortSignal): Promise<AiQuotaUsage> {
  let payload: unknown;
  try {
    payload = await accountHost.quota(signal);
  } catch (error) {
    // 调用方主动取消要原样抛出，否则页面会把「切走页面」显示成查询失败。
    if (signal?.aborted) throw error;
    throw new AiQuotaError(error instanceof AccountRemoteError && error.code === "signedOut" ? "unauthorized" : "unavailable");
  }
  return parseAiQuotaUsage(payload);
}
