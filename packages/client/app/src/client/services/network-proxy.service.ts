/**
 * 出网代理（设置页「网络」）：存在宿主上（宿主插件 network，`$FTAI_HOME/desktop/fetch-proxy.json` 与钥匙串，
 * 与旧版共用），宿主自己的出网（模型、联网搜索、网页抓取、内部服务访问）都按它，保存后立即生效。
 */
import type { ProbeResult, ProxyConfigInput, ProxyConfigView, ResolvedProxyView } from "@/types/host/network";
import { ftaiNetwork } from "./rust/network.rust";
import { RustHostError } from "./rust/rust-client";

/**
 * - `ProxyConfigView`：当前设置。密码只写不读，只以 `hasPassword` 表达是否已设置；`systemUsesPac` 表示系统用了不支持的
 *   PAC，`socksUnsupported` 表示设置或系统里的代理是不支持的 SOCKS；`resolved` 是按已保存设置推导出的、当前真正生效的 0～2 条代理。
 * - `ProxyConfigInput`：整份覆盖写入的设置，不与既有设置合并；`password` 为 `null` 表示保留已存密码，空串表示清除。
 */
export type { ProxyConfigInput, ProxyConfigView, ProxyMode, ResolvedProxyView } from "@/types/host/network";

/** 一次出网探测的结论；`proxyRelated` 为真时才应引导用户去改代理设置。 */
export type ProbeView = ProbeResult;

/**
 * 把 0～2 条生效代理拼成设置页那一行说明。
 *
 * 为什么不是简单的「当前使用 X」：`HTTP_PROXY` 与 `HTTPS_PROXY`（以及 macOS / Windows 系统设置里的 HTTP、HTTPS
 * 两组）本来就是各管一个协议的，两者填不同地址时生效的是两条，收敛成一句就说不清了。只配了其中一个时另一个协议是
 * 直连，这件事也必须写出来——否则用户会以为所有流量都走了那个代理。
 *
 * 来源取第一条：一次推导里的来源不会混——环境变量命中就直接返回，不会再去读系统设置（见宿主插件的 resolve.ts）。
 */
export function formatResolvedProxies(
  resolved: ResolvedProxyView[],
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (resolved.length === 0) return t("settings.network.resolved.none");

  const address = (entry: ResolvedProxyView) =>
    entry.address ?? t("settings.network.resolved.unknownAddress");

  const both = resolved.find((entry) => entry.scope === "both");
  const body = both
    ? t("settings.network.resolved.all", { address: address(both) })
    : (["http", "https"] as const)
        .map((scope) => {
          const protocol = scope.toUpperCase();
          const entry = resolved.find((item) => item.scope === scope);
          return entry
            ? t("settings.network.resolved.scoped", { protocol, address: address(entry) })
            : t("settings.network.resolved.scopedDirect", { protocol });
        })
        .join(" · ");

  const source = t(`settings.network.source.${resolved[0]!.source}`);
  return [body, source].join(" · ");
}

/** 宿主的错误码到 i18n 键的映射。宿主只返回稳定错误码，文案在这里翻译。 */
export const NETWORK_PROXY_ERROR_KEYS: Record<string, string> = {
  "ftai-network/invalid-url": "settings.network.errors.invalidUrl",
  "ftai-network/unsupported-scheme": "settings.network.errors.unsupportedScheme",
  "ftai-network/save-failed": "settings.network.errors.saveFailed",
  "ftai-network/credentials-failed": "settings.network.errors.keyringFailed",
  // 测试连接的目标与代理地址是两个不同的输入，独立错误码对应独立文案，别把用户导向代理设置去排查
  "ftai-network/invalid-origin": "settings.network.errors.invalidOrigin",
  "ftai-network/invalid-username": "settings.network.errors.invalidUsername",
};

/** 宿主拒绝的请求：`code` 是宿主的稳定错误码，连接断开等其余失败为 `failed`。 */
export class NetworkProxyError extends Error {
  constructor(readonly code: string, detail: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "NetworkProxyError";
  }
}

/**
 * 把宿主的拒绝翻成用户可读的 Error，原始错误码留在 `.cause` 上：日志记录的是翻译后的 message，
 * 排查时要知道是哪一步失败。翻译函数由调用方传入（设置页组件传 `useI18n()` 的 `t`），本文件因此不依赖 i18n 实例即可单测。
 */
export function localizeNetworkProxyError(
  error: unknown,
  t: (key: string, params?: Record<string, unknown>) => string,
): Error {
  const code = error instanceof NetworkProxyError ? error.code : error instanceof Error ? error.message : String(error);
  const key = NETWORK_PROXY_ERROR_KEYS[code] ?? "settings.network.errors.unknown";
  const localized = new Error(t(key));
  (localized as Error & { cause?: unknown }).cause = code;
  return localized;
}

const VERDICT_KEYS: Record<string, string> = {
  reachable: "settings.network.verdict.reachable",
  proxy_unreachable: "settings.network.verdict.proxyUnreachable",
  proxy_auth_failed: "settings.network.verdict.proxyAuthFailed",
  target_unreachable: "settings.network.verdict.targetUnreachable",
  timeout: "settings.network.verdict.timeout",
  undetermined: "settings.network.verdict.undetermined",
};

export function localizeVerdict(verdict: string): string {
  return VERDICT_KEYS[verdict] ?? "settings.network.verdict.unknown";
}

/** 宿主的失败按错误码翻成 {@link NetworkProxyError}；宿主连不上这类认不出的码落到兜底。 */
async function translate<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof RustHostError)) throw error;
    throw new NetworkProxyError(error.code in NETWORK_PROXY_ERROR_KEYS ? error.code : "failed", error.message);
  }
}

export const networkProxyService = {
  /** 读当前设置（宿主重读一次，系统代理刚改过也能看到）。失败时抛 {@link NetworkProxyError}。 */
  async config(): Promise<ProxyConfigView> {
    return translate(ftaiNetwork.config());
  },

  /**
   * 整份覆盖写设置，不与既有设置合并。调用方必须传入完整表单内容——包括当前模式下不生效的手动字段（`url`/`username`）——
   * 否则切一次模式就会丢失用户已填但未生效的手动配置。持有表单状态的是设置页，由它在提交前拼出完整输入
   * （见 `buildFetchProxySubmission`）。
   */
  async setConfig(input: ProxyConfigInput): Promise<ProxyConfigView> {
    return translate(ftaiNetwork.setConfig(input));
  },

  /** 按当前生效的代理请求一次目标地址。 */
  async probe(origin: string): Promise<ProbeView> {
    return translate(ftaiNetwork.probe(origin));
  },
};
