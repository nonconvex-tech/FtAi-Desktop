/**
 * 插件权限（契约见 plugin-trust.service.ts）：Rust 宿主协议的 `tsPlugins.trust`、`grant`、`revokeGrant`、可信 Host 与
 * `grantRequests`（宿主侧 apps/rust-host/crates/plugin-host/src/trust.rs）。只做 IO 与错误码翻译。
 */
import { InvalidTrustedHostError, type PluginTrustService } from "@/services/plugin-trust.service";
import type { GrantRequest, PluginTrust } from "@/types/host/plugin-trust";
import { RustHostError, rustRequest, rustWatch } from "./rust-client";

export const pluginTrustServiceRust: PluginTrustService = {
  read: () => rustRequest<PluginTrust>("tsPlugins.trust"),
  grant: (plugin, capability) => rustRequest<PluginTrust>("tsPlugins.grant", { plugin, capability }),
  revokeGrant: (plugin, capability, user) =>
    rustRequest<PluginTrust>("tsPlugins.revokeGrant", user === undefined ? { plugin, capability } : { plugin, capability, user }),
  async addTrustedHost(host) {
    try {
      return await rustRequest<PluginTrust>("tsPlugins.addTrustedHost", { host });
    } catch (error) {
      if (error instanceof RustHostError && error.code === "invalid_trusted_host") throw new InvalidTrustedHostError(host);
      throw error;
    }
  },
  removeTrustedHost: (host) => rustRequest<PluginTrust>("tsPlugins.removeTrustedHost", { host }),
  watchGrantRequests: (onRequests) => rustWatch<GrantRequest[]>("tsPlugins.grantRequests", null, onRequests),
  async answerGrantRequest(id, answer) {
    await rustRequest("tsPlugins.answerGrantRequest", { id, answer });
  },
};
