/**
 * 宿主的审批请求与界面审批卡片之间的转换：卡片的样式由工具决定，卡片上显示的内容取自工具调用的
 * 参数，用户的决定再换回宿主的审批结果（宿主的审批只有「允许这一次」；命令的「始终允许」另由宿主插件 sandbox
 * 写成命令规则，见 command-rules.ts）。
 */
import type { ApprovalOutcome, SessionEvent } from "./session-events";
import type { ChatApprovalRequest } from "@/services/chat.service";
import type { ApprovalDecision } from "@/types";
import { COMMAND_TOOLS } from "./chat-events";

/**
 * 越出沙箱写文件时申请审批的工具与它写的路径参数，卡片按「写入文件」显示这个路径：文件工具的 write、edit，
 * 与 @ftai/plugin-documents 写 Office、PDF 的工具。
 */
const FILE_WRITE_TOOLS: ReadonlyMap<string, string> = new Map([
  ["write", "file_path"],
  ["edit", "file_path"],
  ["documents_create", "path"],
  ["documents_update", "path"],
  ["documents_batch", "path"],
  ["documents_convert", "destination_path"],
]);

/** 审批卡片的样式：命令、写文件，其余按「使用工具」显示工具名。 */
export function approvalKind(toolName: string): ChatApprovalRequest["kind"] {
  if (COMMAND_TOOLS.has(toolName)) return "commandExecution";
  return FILE_WRITE_TOOLS.has(toolName) ? "fileChange" : "toolCall";
}

/**
 * 审批卡片上显示的内容，取自工具调用的参数（JSON 文本）：命令取 `command`，写文件取工具写的路径，其他工具显示整份参数。
 * 参数不是 JSON 或没有对应字段时显示原文；找不到这次调用时不显示。
 */
export function approvalDetail(toolName: string, args: string | undefined): string | undefined {
  if (args === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args;
  }
  const key = COMMAND_TOOLS.has(toolName) ? "command" : FILE_WRITE_TOOLS.get(toolName);
  if (key === undefined) return JSON.stringify(parsed, null, 2);
  const value = (parsed as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : args;
}

/**
 * 新到的会话事件里已经有了结论的工具调用：审批记下了结论（`approval/decided`，对上它在窗口里的 `approval/asked` 取到调用），
 * 或调用有了结果。别处（手机端）先答时，界面据此撤掉同一次调用的审批与提问卡片。
 * @param appended - 这次新追加的持久事件。
 * @param events - 会话事件窗口里的全部持久事件（含新追加的）。
 */
export function settledCallIds(appended: readonly SessionEvent[], events: readonly SessionEvent[]): Set<string> {
  const callIdByAskedId = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "approval/asked") continue;
    const asked = (event as SessionEvent<"approval/asked">).data;
    if (asked.callId !== undefined) callIdByAskedId.set(asked.id, asked.callId);
  }
  const settled = new Set<string>();
  for (const event of appended) {
    if (event.type === "tool/result") settled.add(event.data.message.toolCallId);
    if (event.type !== "approval/decided") continue;
    const callId = callIdByAskedId.get((event as SessionEvent<"approval/decided">).data.id);
    if (callId !== undefined) settled.add(callId);
  }
  return settled;
}

/** 界面卡片的决定换成宿主的审批结果。 */
export const APPROVAL_OUTCOMES: Readonly<Record<ApprovalDecision, ApprovalOutcome>> = {
  accept: "allowed-once",
  decline: "rejected",
  cancel: "cancelled",
};
