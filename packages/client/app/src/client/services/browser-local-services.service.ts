import { browserLocalServicesIpc } from "@shared/ipc/browser-local-services";
import type { LocalServicesSnapshot } from "@shared/browser/browser-local-services";
import { call, subscribe, type UnlistenFn } from "@/lib/ipc";

/**
 * 新标签页上「本机正在提供网页的服务」。
 *
 * 订阅按 webContents + 调用方给的 token 记账：主进程只在有订阅者时扫描，同一 token 重复订阅按覆盖处理；
 * 渲染进程销毁或整页重载时由主进程整体退订。
 */
export const browserLocalServicesService = {
  /** 登记为订阅者并返回当前快照；之后的变化经 onChanged 推送。 */
  subscribe(token: string): Promise<LocalServicesSnapshot> {
    return call(browserLocalServicesIpc.subscribe, { token });
  },
  unsubscribe(token: string): Promise<void> {
    return call(browserLocalServicesIpc.unsubscribe, { token });
  },
  onChanged(handler: (snapshot: LocalServicesSnapshot) => void): UnlistenFn {
    return subscribe(browserLocalServicesIpc.changed, handler);
  },
};
