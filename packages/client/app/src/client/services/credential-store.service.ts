/**
 * 登录与各种密钥这次能不能保存下来（宿主侧 apps/rust-host/plugins/credentials-keyring/src/store.rs）。存不下来时照常能登录，只在这次
 * 运行里有效。
 */
import type { CredentialStoreImpact, CredentialStoreState } from "@/types/host/credential-store";

export type { CredentialStoreImpact, CredentialStoreState };

/** 失败抛 `RustHostError`，由界面按失败提示。 */
export interface CredentialStoreService {
  /** 常驻订阅：连上时先给一份，之后每次变化给一份；返回停止订阅。 */
  watch(onState: (state: CredentialStoreState) => void): () => void;
  /** 再试一次能不能用，返回这时的状态。 */
  retry(): Promise<CredentialStoreState>;
  /** 从空的开始之后，本机哪些内容会受影响。 */
  impact(): Promise<CredentialStoreImpact[]>;
  /** 不要读不出来的那份，从空的开始；这次运行里的登录随即存下。 */
  startOver(): Promise<void>;
}
