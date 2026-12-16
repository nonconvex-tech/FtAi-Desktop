import { logger } from "@/lib/logger";

/** 设置页的原始 localStorage 偏好；保留旧版写下的键和值格式。 */
const NETWORK_TEST_URL = "ftai:settings:network:test-url";
/** 自动归档不活跃对话的天数（0 是关闭）；只记在本机。 */
const AUTO_ARCHIVE_DAYS = "ftai:settings:auto-archive-days";
export const settingsPreferencesService = {
  /** 本地存储不可用时退回默认值、写入时只记告警：测试地址只是便利偏好，不影响设置页使用。 */
  networkTestUrl(fallback: string): string {
    try {
      return localStorage.getItem(NETWORK_TEST_URL) ?? fallback;
    } catch (error) {
      logger.warn("[settings-preferences] 读取网络测试地址失败", error);
      return fallback;
    }
  },
  setNetworkTestUrl(value: string): void {
    try {
      localStorage.setItem(NETWORK_TEST_URL, value);
    } catch (error) {
      logger.warn("[settings-preferences] 保存网络测试地址失败", error);
    }
  },
  /** 存的原始值；没存过时为 null。认不认得由调用方判断。 */
  autoArchiveDays(): string | null {
    return localStorage.getItem(AUTO_ARCHIVE_DAYS);
  },
  setAutoArchiveDays(days: number): void {
    localStorage.setItem(AUTO_ARCHIVE_DAYS, String(days));
  },
};
