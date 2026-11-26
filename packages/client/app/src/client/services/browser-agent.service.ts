import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { call } from "@/lib/ipc";

/**
 * 内置浏览器 Agent 的宿主侧收尾。页面操作命令由 browser-tool 发出（见 browserAgentInvoke），不在这里。
 */
export const browserAgentService = {
  /**
   * 断开 Agent 挂在标签上的调试连接。挂着调试连接时 Chromium 不做无响应检测，
   * 轮次结束必须断开；页面已销毁时主进程返回失败，失败按 call 抛错由调用方吞掉。
   */
  detach(tabId: string, webContentsId: number): Promise<null> {
    return call(browserAgentIpc.detach, { tabId, webContentsId });
  },
};
