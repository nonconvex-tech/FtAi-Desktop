/**
 * 命令审批卡片上的「始终允许以"…"开头的命令」（Rust 宿主 sandbox 插件的 `ftaiCommandRules.*`）：候选前缀要对照宿主上
 * 已有的规则，写入的规则之后以它开头的命令在沙箱外执行、不再询问。
 */
import { logger } from "@/lib/logger";
import { rustRequest } from "./rust-client";

/**
 * 审批卡片上「始终允许」的候选前缀。
 * @param toolName - 申请审批的工具。
 * @param command - 工具调用参数里的命令文本。
 * @returns 候选前缀；不该给候选或调用失败时为 undefined。
 */
export async function commandPrefixProposal(toolName: string, command: string): Promise<string[] | undefined> {
  try {
    return (await rustRequest<string[] | null>("ftaiCommandRules.allowPrefixProposal", { toolName, command })) ?? undefined;
  } catch (error) {
    logger.error("[approval] 读取「始终允许」的候选前缀失败", error);
    return undefined;
  }
}

/**
 * 把前缀写成 allow 规则。写入失败只记错误：这一次的批准照常生效（同旧版）。
 * @param prefix - 卡片上显示的候选前缀。
 */
export async function allowCommandPrefix(prefix: readonly string[]): Promise<void> {
  try {
    await rustRequest("ftaiCommandRules.allowPrefix", { prefix: [...prefix] });
  } catch (error) {
    logger.error("[approval] 写入「始终允许」的命令规则失败", error);
  }
}
