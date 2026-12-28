import { net } from "electron";
import type { UpdateAction, UpdateIdentity } from "@shared/ipc/updater";
import { getDeviceId } from "../device-id";

/** 后端下发的更新决策，字段已归一化为客户端使用的形状。 */
export interface UpdateDecision {
  action: UpdateAction;
  channel: "stable" | "beta";
  targetVersion: string | null;
  /** 该客户端应当使用的更新源；为空表示后端不下发指向，用内置默认源。 */
  feedUrl: string | null;
  rolloutHit: boolean;
}

const DECISION_PATH = "/api/v1/system/app-update/check";

/**
 * 决策请求超时。检查更新本身可以慢，但决策不能：拿不到就该立刻用内置默认源继续，
 * 让用户为了一个「用哪个源」的问题多等几秒没有意义。
 */
const DECISION_TIMEOUT_MS = 3_000;

/**
 * 未知取值的兜底：后端的 action / channel 是封闭枚举，将来加值时旧客户端不能因此炸掉。
 * 未知 action 按 `optional`（提示但不锁死），未知 channel 按 `stable`。
 */
function normalizeAction(value: unknown): UpdateAction {
  return value === "none" || value === "forced" ? value : "optional";
}

function normalizeChannel(value: unknown): "stable" | "beta" {
  return value === "beta" ? "beta" : "stable";
}

type DecisionFetch = (url: string, init: RequestInit) => Promise<Response>;

function normalizeString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * 向后端查询本机应当使用的更新源与动作。
 *
 * **任何失败都返回 null**，调用方据此回落到内置默认源。这是本方案的硬要求：
 * 更新链路不能因为决策接口超时、报错或返回垃圾而中断。
 *
 * 设了 `FTAI_UPDATE_FEED_URL` 时直接跳过请求——那个环境变量是本地联调固定更新源的
 * 逃生口，被决策覆盖就失去了意义。
 *
 * 经 Electron 的网络栈发出，与更新包的下载走同一条路：认系统信任库里的证书与系统代理。Node 的 `fetch` 两样都不认，
 * 公司网络里这一步会一直失败、回落到默认源，灰度与强制更新都不生效。
 */
export async function fetchUpdateDecision(
  currentVersion: string,
  identity: UpdateIdentity,
  fetcher: DecisionFetch = (url, init) => net.fetch(url, init),
): Promise<UpdateDecision | null> {
  if (process.env.FTAI_UPDATE_FEED_URL) return null;

  const query = new URLSearchParams({
    current_version: currentVersion,
    device_id: getDeviceId(),
    channel_preference: identity.channelPreference,
    is_internal: identity.isInternal ? "true" : "false",
    platform: process.platform,
    arch: process.arch,
  });
  const url = `${__FTAI_BASE_URL__.replace(/\/+$/, "")}${DECISION_PATH}?${query}`;

  try {
    const response = await fetcher(url, {
      signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
      // `net.fetch` 用应用的默认会话，不写明就会带上里面的 cookie、用上缓存；决策是匿名的，每次都要最新的
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") return null;

    const raw = payload as Record<string, unknown>;
    return {
      action: normalizeAction(raw.action),
      channel: normalizeChannel(raw.channel),
      targetVersion: normalizeString(raw.target_version),
      feedUrl: normalizeString(raw.feed_url),
      rolloutHit: raw.rollout_hit === true,
    };
  } catch {
    return null;
  }
}
