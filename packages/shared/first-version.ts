/**
 * 这台机器开始使用 FtAi 的版本，存在主进程偏好里，由主进程在启动时写一次、之后不再改。
 * 早于开始记录的版本用过的机器记为 `"0"`；界面据此区分全新安装与升级（如新功能引导只给升级的用户看）。
 */
export const FIRST_VERSION_PREFERENCE_KEY = "app:first-version";
