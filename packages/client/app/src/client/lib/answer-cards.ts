/** 回答下方的卡片：从这一轮的工具结果里取出模型建过的定时任务与对话。 */
import type { Message } from "@/types";

/** 建任务与改任务的模型工具（Rust 宿主的 schedule 插件，apps/rust-host/plugins/schedule/src/tools.rs）。 */
const SCHEDULE_WRITE_TOOLS: ReadonlySet<string> = new Set(["schedule_create", "schedule_update"]);

/**
 * 一轮里模型建过或改过的定时任务，按出现顺序去重；回答下方据此显示任务卡片。
 * 工具把结果写成 JSON：成功时是任务本身（带 `id`），被拒绝时是带 `code` 的错误，后者不算。
 */
export function scheduleToolTaskIds(messages: readonly Pick<Message, "blocks">[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool") continue;
      const item = block.item;
      if (item.type !== "toolCall" || !SCHEDULE_WRITE_TOOLS.has(item.tool) || item.status !== "completed" || !item.output) continue;
      let value: unknown;
      try {
        value = JSON.parse(item.output);
      } catch {
        continue;
      }
      if (typeof value !== "object" || value === null || "code" in value) continue;
      const id = (value as { id?: unknown }).id;
      if (typeof id === "string" && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** 一轮里模型用 `chat_create` 建出的对话，按出现顺序去重；回答下方据此显示「打开聊天」。 */
export function chatCreateSessionIds(messages: readonly Pick<Message, "blocks">[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool" || block.item.type !== "toolCall") continue;
      const id = block.item.createdSessionId;
      if (id !== undefined && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}
