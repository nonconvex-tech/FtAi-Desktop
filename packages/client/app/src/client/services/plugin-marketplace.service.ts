/**
 * 能力包市场服务：直接消费 Rust 宿主 `ftaiPacks.market` 返回的强类型市场目录与本机状态，
 * 并保留语义化版本号比较工具函数（供功能提示等模块共用）。
 */
import type { PackMarket } from "@/types/host/packs";
import { logger } from "@/lib/logger";
import { ftaiPacks } from "@/services/rust/packs.rust";
import { RustHostError } from "@/services/rust/rust-client";

export type MarketplaceErrorCode = "unavailable" | "fetch_failed";

/**
 * 市场目录请求失败。
 *
 * `message` 只承载排查信息，展示层一律通过 `code` 映射多语言文案。
 */
export class MarketplaceError extends Error {
  readonly code: MarketplaceErrorCode;

  constructor(code: MarketplaceErrorCode, message?: string) {
    super(message ?? `Marketplace request failed with error code: ${code}`);
    this.name = "MarketplaceError";
    this.code = code;
  }
}

/**
 * 将任意异常归一为可直接映射多语言文案的错误码，供展示层使用。
 */
export function marketplaceErrorCode(error: unknown): MarketplaceErrorCode {
  return error instanceof MarketplaceError ? error.code : "fetch_failed";
}

/**
 * 比较两个语义化版本号。
 *
 * @returns 若 v1 > v2 返回 1；若 v1 < v2 返回 -1；相等返回 0
 */
export function compareVersions(v1: string, v2: string): number {
  if (v1 === v2) return 0;
  if (!v1) return -1;
  if (!v2) return 1;

  const cleanV1 = v1.trim().replace(/^[vV]/, "");
  const cleanV2 = v2.trim().replace(/^[vV]/, "");

  const parts1 = cleanV1.split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const parts2 = cleanV2.split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);

  const maxLength = Math.max(parts1.length, parts2.length, 3);
  for (let i = 0; i < maxLength; i++) {
    const num1 = parts1[i] ?? 0;
    const num2 = parts2[i] ?? 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }

  return 0;
}

function fail(code: string, message: string, details: unknown): never {
  const detail = (details as { message?: unknown } | undefined)?.message;
  const text = typeof detail === "string" && detail ? detail : message;
  const mapped: MarketplaceErrorCode =
    code === "ftai-packs/market-unavailable" ? "unavailable" : "fetch_failed";
  throw new MarketplaceError(mapped, text);
}

/**
 * 读取官方能力包市场目录（含宿主算好的版本兼容性与本机安装状态）。
 * `refresh: true` 会绕过宿主 5 分钟缓存并顺带触发一次后台预装与自动更新检查。
 */
export async function fetchMarketplaceCatalog(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<PackMarket> {
  try {
    return await ftaiPacks.market(options.refresh ?? false, options.signal);
  } catch (error) {
    if (!options.signal?.aborted) logger.warn("[marketplace] could not load the pack market", error);
    if (error instanceof RustHostError) return fail(error.code, error.message, error.details);
    throw error;
  }
}
