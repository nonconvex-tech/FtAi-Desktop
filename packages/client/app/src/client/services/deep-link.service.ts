import { deepLinkIpc } from "@shared/ipc/deep-link";
import { dialogIpc } from "@shared/ipc/dialog";
import { call, hasDesktopBridge, subscribe, type UnlistenFn } from "@/lib/ipc";
import { translate } from "@/i18n";
import { logger } from "@/lib/logger";

/**
 * `ftai://` 业务链接的 IO：主进程转发的链接事件、冷启动积压的拉取与系统提示框。
 * 路由、启动门禁与待确认请求队列在 composables/useDeepLinkRequests.ts。
 */

/** 订阅主进程转发的业务链接。 */
export function onDeepLinkUrls(callback: (urls: string[]) => void): UnlistenFn {
  return subscribe(deepLinkIpc.received, (url) => callback([url]));
}

/**
 * 取回冷启动期间积压的链接。
 * 系统带着链接拉起应用时，主进程的广播早于前端注册监听器，只能由前端主动拉取一次。
 */
export async function takePendingDeepLinks(): Promise<string[] | null> {
  try {
    return await call(deepLinkIpc.takePending);
  } catch (error) {
    // 浏览器预览与单元测试环境没有桌面 IPC，按无积压处理即可，不影响运行时监听。
    logger.warn("Could not read pending Skill deep links", error);
    return null;
  }
}

/** 未登录或 onboarding 未完成时收到链接：用系统提示框告知，链接本身不缓存。 */
export async function showDeepLinkOnboardingRequired(
  descriptionKey = "skillDeepLink.onboardingRequiredDescription",
) {
  try {
    if (hasDesktopBridge()) {
      await call(dialogIpc.showMessageBox, {
        type: "info",
        title: translate("skillDeepLink.onboardingRequiredTitle"),
        message: translate(descriptionKey),
      });
      return;
    }
  } catch (error) {
    logger.warn("Could not show the Skill deep-link onboarding requirement", error);
  }
}
