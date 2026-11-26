/**
 * 命令表：Rust 宿主 Agent 核心的 `commands.*`（插件注册给用户用的斜杠命令）。失败抛 `RustHostError`。
 */
import type { CommandDescriptor, CommandExecution } from "@/types/host/commands";
import { rustRequest, rustWatch } from "./rust-client";

export const hostCommands = {
  list: (sessionId: string): Promise<CommandDescriptor[]> => rustRequest("commands.list", { sessionId }),
  /** 没有这条命令时为 null。 */
  execute: (sessionId: string, line: string): Promise<CommandExecution | null> => rustRequest("commands.execute", { sessionId, line }),
  /** 常驻订阅变化推送（每次订阅宿主先推一次），返回停止订阅。 */
  watch: (onChanged: () => void): (() => void) => rustWatch("commands.watch", null, onChanged),
};
