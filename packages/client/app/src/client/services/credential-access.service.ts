/**
 * 插件的凭据访问：第三方插件读不是它自己存的凭据（FtAi 里配的、别的插件存的）要用户允许。宿主记下用户的允许与这次运行里插件
 * 读过、还没允许的请求；界面在请求出现时提示一次，「功能与插件」页能允许、撤销（宿主侧见 crates/plugin-host 的 credentials.rs）。
 */
import type { CredentialAccessEntry, CredentialAccessSnapshot } from "@/types/host/plugin-credentials";

export type { CredentialAccessEntry, CredentialAccessSnapshot };

/** 失败抛 `RustHostError`，由界面按失败提示。 */
export interface CredentialAccessService {
  /** 常驻订阅：连上时先给一份，之后每次变化给一份；返回停止订阅。 */
  watch(onSnapshot: (snapshot: CredentialAccessSnapshot) => void): () => void;
  /** 允许这个插件读这个引用，从它下一次读起生效。 */
  allow(entry: CredentialAccessEntry): Promise<void>;
  /** 撤销一条允许。 */
  revoke(entry: CredentialAccessEntry): Promise<void>;
}
