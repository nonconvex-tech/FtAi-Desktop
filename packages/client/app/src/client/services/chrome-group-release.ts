import { browserExternalService, fireExternalNotice } from "./browser-external.service";

/**
 * 对话被删除或归档时，
 * 通知扩展收掉这个对话在 Chrome 里的标签页分组：FtAi 开的页面关掉，用户拖进来的页面移出分组、保留。
 *
 * 发法见 fireExternalNotice。扩展那边的记录会在发现分组不在时自己清掉。
 */
export function releaseChromeGroup(conversationId: string): void {
  fireExternalNotice(() => browserExternalService.closeGroup({ conversationId }));
}
