import { browserExternalService } from "./browser-external.service";

/**
 * 对话被删除或归档时，
 * 通知扩展收掉这个对话在 Chrome 里的标签页分组：FtAi 开的页面关掉，用户拖进来的页面移出分组、保留。
 *
 * 发出去就不管：Chrome 没连着、扩展报错都算了，不重试，也不记下来等连上再补做——
 * 补做可能在用户早已忘了这件事的时候突然关掉一批页面。扩展那边的记录会在发现分组不在时自己清掉。
 * 管理端开关关着（最后一次告诉主进程的值）时不发：主进程那时没有这条通道。
 */
export function releaseChromeGroup(conversationId: string): void {
  if (!browserExternalService.enabled()) return;
  void Promise.resolve()
    .then(() => browserExternalService.closeGroup({ conversationId }))
    .catch(() => {});
}
