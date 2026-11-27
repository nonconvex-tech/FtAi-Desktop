/** 回答下方的卡片：从这一轮的工具结果里取出模型建过的定时任务与对话，以及 FTShare 的限额提示。 */
import type { FtshareLimitKind, FtshareLimitNotice, Message } from "@/types";

/** FtAi 官网的 FTShare 页面：注册、获取 API Key、查看额度与升级套餐都在这里。 */
export const FTSHARE_WEBSITE_URL = "https://ftai.chat/ftshare";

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

/** 一轮里多次受限时提示卡只取一条：额度用完最要紧，其次是套餐受限，短时限流稍后就恢复、最轻。 */
const FTSHARE_LIMIT_PRIORITY: Readonly<Record<FtshareLimitKind, number>> = { quotaLimit: 3, routeNotAllowed: 2, burstRateLimit: 1 };

/** 一轮里 `data_query` 收到的 FTShare 拒绝，按优先级取一条，同级取最后一次；回答下方据此显示至多一张提示卡。 */
export function ftshareLimitNoticeInMessages(messages: readonly Pick<Message, "blocks">[]): FtshareLimitNotice | null {
  let found: FtshareLimitNotice | null = null;
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool" || block.item.type !== "toolCall") continue;
      const notice = block.item.ftshareLimit;
      if (notice && (!found || FTSHARE_LIMIT_PRIORITY[notice.kind] >= FTSHARE_LIMIT_PRIORITY[found.kind])) found = notice;
    }
  }
  return found;
}
