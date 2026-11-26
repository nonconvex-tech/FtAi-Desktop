/**
 * 出网代理的设置与测试连接：Rust 宿主的核心插件 network（宿主协议 `ftaiNetwork.*`，apps/rust-host/plugins/network）。
 * 设置文件与 0.12 共用（`$FTAI_HOME/desktop/fetch-proxy.json`）。失败抛 `RustHostError`，错误码同 0.12（`ftai-network/*`）。
 */
import type { ProbeResult, ProxyConfigInput, ProxyConfigView } from "@/types/host/network";
import { rustRequest } from "./rust-client";

export const ftaiNetwork = {
  /** 当前设置与按它生效的代理（宿主重读一次）。 */
  config: (): Promise<ProxyConfigView> => rustRequest("ftaiNetwork.config"),
  /** 整份覆盖写设置。 */
  setConfig: (input: ProxyConfigInput): Promise<ProxyConfigView> => rustRequest("ftaiNetwork.setConfig", input),
  /** 按当前生效的代理请求一次目标地址。 */
  probe: (origin: string): Promise<ProbeResult> => rustRequest("ftaiNetwork.probe", { origin }),
};
