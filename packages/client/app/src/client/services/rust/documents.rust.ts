/**
 * 文档插件 @ftai/plugin-documents 的 remote（命名空间 `ftaiDocuments`）：pptx 的张数、画布尺寸与逐张 HTML，
 * 取代 app-server 的 `document/preview*` 中 pptx 的部分。
 * 后端在 Rust 宿主的 TS 插件进程里，服务层经 {@link rustPluginRemote} 直接取，不经插件上下文；插件重启后拿到的是新挂上的那一份。
 */
import type { RemoteNamespaceMap } from "@ftai/plugin-sdk/remote";
import type {} from "@ftai/plugin-documents/remote";
import { rustPluginRemote } from "./plugin-remote.rust";

export type FtaiDocumentsRemote = RemoteNamespaceMap["ftaiDocuments"];

/** 当前的命名空间；宿主上还没有时等它出现。 */
export function ftaiDocuments(): Promise<FtaiDocumentsRemote> {
  return rustPluginRemote<FtaiDocumentsRemote>("ftaiDocuments");
}
