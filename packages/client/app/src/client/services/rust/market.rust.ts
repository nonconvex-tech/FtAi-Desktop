/**
 * 行情插件 @ftai/plugin-market 的 remote（命名空间 `ftaiMarket`）：实时行情的报价流、行情 REST、证券搜索与行情卡片快照的写入。
 * 后端在 Rust 宿主的 TS 插件进程里，服务层经 {@link rustPluginRemote} 直接取，
 * 不经插件上下文；插件重启后拿到的是新挂上的那一份。
 */
import type { RemoteNamespaceMap } from "@ftai/plugin-sdk/remote";
import type {} from "@ftai/plugin-market/remote";
import { rustPluginRemote } from "./plugin-remote.rust";

export type FtaiMarketRemote = RemoteNamespaceMap["ftaiMarket"];

/** 当前的命名空间；宿主上还没有时等它出现。 */
export function ftaiMarket(): Promise<FtaiMarketRemote> {
  return rustPluginRemote<FtaiMarketRemote>("ftaiMarket");
}
