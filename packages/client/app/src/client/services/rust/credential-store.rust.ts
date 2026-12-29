/** 凭据存不存得下（契约见 credential-store.service.ts）：Rust 宿主协议的 `credentialStore.*`。只做 IO。 */
import type { CredentialStoreImpact, CredentialStoreService, CredentialStoreState } from "@/services/credential-store.service";
import { rustRequest, rustWatch } from "./rust-client";

export const credentialStoreServiceRust: CredentialStoreService = {
  watch: (onState) => rustWatch<CredentialStoreState>("credentialStore.watch", null, onState),
  retry: () => rustRequest<CredentialStoreState>("credentialStore.retry", null),
  impact: () => rustRequest<CredentialStoreImpact[]>("credentialStore.impact", null),
  async startOver() {
    await rustRequest("credentialStore.startOver", null);
  },
};
