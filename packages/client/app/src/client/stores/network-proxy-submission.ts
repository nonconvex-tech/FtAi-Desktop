import type {
  ProxyConfigInput,
  ProxyMode,
} from "@/services/network-proxy.service";

/** 网络设置页表单的当前状态（五个 ref 的快照）。 */
export interface FetchProxyFormState {
  mode: ProxyMode;
  url: string;
  username: string;
  noProxy: string;
  password: string;
}

/**
 * 表单当前状态 -> 提交给 `setFetchProxyConfig` 的完整输入。
 *
 * `fetch_proxy_set_config` 是整份覆盖写、不与既有配置合并，任何模式下都必须
 * 带上表单当前持有的完整值——包括 off/system 模式下不生效的 url/username/
 * noProxy——不能按模式清空，否则用户切一次「跟随系统」保存就会把手动配置冲掉
 * （spec Story 2 场景 6）。
 *
 * 密码有三种语义：留空（`null`，不改动已存密码）、填了新值（提交新值）、
 * 显式清除（`passwordOverride` 传空串，优先于密码框里未提交的文本）。
 */
export function buildFetchProxySubmission(
  state: FetchProxyFormState,
  /** 只在明确清除密码时传入（空串）；未传时按 `state.password` 决定：留空表示不改动。 */
  passwordOverride?: string,
): ProxyConfigInput {
  return {
    mode: state.mode,
    url: state.url.trim() || null,
    username: state.username.trim() || null,
    noProxy: state.noProxy.trim(),
    password:
      passwordOverride !== undefined
        ? passwordOverride
        : state.password || null,
  };
}
