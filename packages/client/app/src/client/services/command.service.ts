/**
 * 宿主的命令表：TS 插件注册的斜杠命令，界面并进输入框的斜杠建议，选中或提交时交给宿主执行。
 */
import type { CommandDescriptor, CommandExecution } from "@/types/host/commands";
import { hostCommands } from "./rust/commands.rust";

export interface CommandService {
  /** 这个会话看得到的命令，按名字排好。 */
  list(sessionId: string): Promise<readonly CommandDescriptor[]>;
  /** 执行一行斜杠命令，不交给模型。宿主已经没有这条命令时为 null；处理函数失败时拒绝。 */
  execute(sessionId: string, line: string): Promise<CommandExecution | null>;
  /** 命令表可能变了（订阅时先来一次）；返回取消订阅。 */
  onChanged(handler: () => void): () => void;
}

export const commandService: CommandService = {
  list: hostCommands.list,
  execute: hostCommands.execute,
  onChanged: hostCommands.watch,
};
