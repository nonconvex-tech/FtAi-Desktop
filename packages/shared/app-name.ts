/**
 * 应用名。
 *
 * 切 Beta / 正式版时改这里，并同步两个进程外、读不到 TS 常量的地方（各自注释都指回本文件）：
 * - `electron-builder.yml` 的 `mac.extendInfo`：CFBundleDisplayName 是 macOS 展示名，
 *   CFBundleName 必须保持内部名，供 Electron 查找同名的 Helper 应用；
 * - `scripts/dev/dev-electron.mjs`：开发态修补 Electron.app 的显示名；开发版 userData 目录名是内部名加「 Dev」。
 */

/** 内部名：`app.name`、userData 目录与 macOS CFBundleName/Helper 命名都用它。 */
export const APP_INTERNAL_NAME: string = "FtAi Desktop";

/** 显示名：托盘提示、窗口标题、原生菜单与关于对话框都用它。 */
export const APP_DISPLAY_NAME: string = "FtAi Desktop Beta";

/** 侧栏品牌标识旁是否显示 Beta 标签：跟随显示名，避免两处各自漂移。 */
export const SHOW_BETA_TAG = APP_DISPLAY_NAME !== APP_INTERNAL_NAME;
