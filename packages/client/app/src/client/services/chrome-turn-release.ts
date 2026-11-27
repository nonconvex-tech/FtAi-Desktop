import { translate } from "@/i18n";
import { browserExternalService } from "./browser-external.service";

/**
 * Chrome 分组名里用的对话标题——取对话当前标题，取不到（新对话还没起标题）时用新对话默认标题的同一条文案
 * （session.newSession，中文「新会话」、英文 New chat），与侧栏里看到的一致。
 * 只有空白的标题同样算取不到：否则分组名会变成光秃秃的「✅ FtAi - 」。
 */
export function chromeConversationTitle(title: string | null | undefined): string {
  return title?.trim() ? title : translate("session.newSession");
}

/**
 * 一轮结束或用户点停止时，通知扩展卸掉本对话的调试器、撤光标与光晕，
 * 并让 FtAi 侧作废这个对话的元素编号、中止进行中的动作。
 * 同时带上对话标题，扩展用它把分组从 ⏳ 改成「✅ FtAi - 标题」；调用方都用 chromeConversationTitle 取标题。
 *
 * 照 releaseChromeGroup 的做法：跟随管理端开关（最后一次告诉主进程的值），发出去就不管——Chrome 没连着、IPC 失败、
 * 同步抛错都吞掉，不重试，也不记下来等连上再补做（没连着时扩展那边本来就没有调试器可卸）。
 */
export function endChromeTurn(conversationId: string, title: string): void {
  if (!browserExternalService.enabled()) return;
  void Promise.resolve()
    .then(() => browserExternalService.turnEnd({ conversationId, title }))
    .catch(() => {});
}

/**
 * 用户在这个对话里亲手发了消息、FtAi 解除了「已取消」——通知扩展也清掉这个对话本轮的取消标记。
 * 扩展自己的「本轮不再重挂」要到 turn.end 才复位，不通知的话同一轮里（插话、排队之后）的 Chrome 操作照样被扩展拒绝。
 * 与 endChromeTurn 同样跟随管理端开关、发出去就不管：Chrome 没连着时扩展那边本来也没有这一轮的标记。
 */
export function resumeChromeControl(conversationId: string): void {
  if (!browserExternalService.enabled()) return;
  void Promise.resolve()
    .then(() => browserExternalService.resumeControl({ conversationId }))
    .catch(() => {});
}
