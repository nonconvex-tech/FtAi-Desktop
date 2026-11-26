/** 设置页的原始 localStorage 偏好；保留旧版写下的键和值格式。 */
const NETWORK_TEST_URL = "ftai:settings:network:test-url";
/** 自动归档不活跃对话的天数（0 是关闭）；只记在本机。 */
const AUTO_ARCHIVE_DAYS = "ftai:settings:auto-archive-days";
export const settingsPreferencesService = {
  networkTestUrl(fallback: string): string {
    return localStorage.getItem(NETWORK_TEST_URL) ?? fallback;
  },
  setNetworkTestUrl(value: string): void {
    localStorage.setItem(NETWORK_TEST_URL, value);
  },
  /** 存的原始值；没存过时为 null。认不认得由调用方判断。 */
  autoArchiveDays(): string | null {
    return localStorage.getItem(AUTO_ARCHIVE_DAYS);
  },
  setAutoArchiveDays(days: number): void {
    localStorage.setItem(AUTO_ARCHIVE_DAYS, String(days));
  },
};
