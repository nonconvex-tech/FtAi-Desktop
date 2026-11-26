/**
 * 「插件权限」（docs/rust-host/plugin-capabilities.md）：用户按插件给的危险能力（切到完全访问、代答审批、FTShare 令牌），插件网页
 * 接口收的可信 Host（默认只收本机），以及等用户答的授权请求。设置存在宿主，改了当场生效（宿主侧见 crates/plugin-host 的
 * trust.rs）。FTShare 令牌的授权按插件 × FtAi 用户记，授权带 `user`（docs/rust-host/plugin-capabilities.md）。
 */
import type { Capability, GrantAnswer, GrantRequest, PluginGrant, PluginTrust } from "@/types/host/plugin-trust";

export type { Capability, GrantAnswer, GrantRequest, PluginGrant, PluginTrust };

/** 可信 Host 的写法不对（只收 `host`、`host:port` 与 `*.example.com`），设置没变。 */
export class InvalidTrustedHostError extends Error {
  constructor(readonly host: string) {
    super(`not a host pattern: ${host}`);
    this.name = "InvalidTrustedHostError";
  }
}

/** 改设置的都答改完的设置。写法不对抛 {@link InvalidTrustedHostError}，其余失败抛 `RustHostError`。 */
export interface PluginTrustService {
  read(): Promise<PluginTrust>;
  /** 给插件一项危险的能力（审批卡上的「以后让它代答」）。 */
  grant(plugin: string, capability: Capability): Promise<PluginTrust>;
  /** 撤销一条授权；按用户记的（带 `user`）要给出是哪位用户的。 */
  revokeGrant(plugin: string, capability: Capability, user?: string): Promise<PluginTrust>;
  /** 加一条可信 Host；宿主按小写规范化，已有的不重复加。 */
  addTrustedHost(host: string): Promise<PluginTrust>;
  removeTrustedHost(host: string): Promise<PluginTrust>;
  /** 跟随等用户答的授权请求（切到完全访问、FTShare 令牌，按到达顺序）：连上时先给一份，之后每次变化给一份。返回停止跟随。 */
  watchGrantRequests(onRequests: (requests: GrantRequest[]) => void): () => void;
  /** 答一条请求；已经撤回（超时、插件不等了）的宿主什么也不做。 */
  answerGrantRequest(id: string, answer: GrantAnswer): Promise<void>;
}
