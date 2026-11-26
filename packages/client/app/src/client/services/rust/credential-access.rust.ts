/**
 * 插件的凭据访问（契约见 credential-access.service.ts）：Rust 宿主协议的 `pluginCredentials.*`（宿主侧
 * apps/rust-host/crates/plugin-host/src/credentials.rs）。只做 IO。
 */
import type { CredentialAccessService } from "@/services/credential-access.service";
import type { CredentialAccessSnapshot } from "@/types/host/plugin-credentials";
import { rustRequest, rustWatch } from "./rust-client";

export const credentialAccessServiceRust: CredentialAccessService = {
  watch: (onSnapshot) => rustWatch<CredentialAccessSnapshot>("pluginCredentials.watch", null, onSnapshot),
  async allow(entry) {
    await rustRequest("pluginCredentials.allow", entry);
  },
  async revoke(entry) {
    await rustRequest("pluginCredentials.revoke", entry);
  },
};
