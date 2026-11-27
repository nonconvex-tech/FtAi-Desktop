/** 由 scripts/build/build-electron.mjs 的 esbuild define 注入，取自 package.json 与构建期环境变量。 */
declare const __APP_VERSION__: string;
/** 扩展的下载目录（环境变量 FTAI_BROWSER_EXTENSION_DOWNLOAD_URL，缺省空串 = 这个构建不提供下载）。 */
declare const __FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__: string;
/** 配套的扩展版本（apps/browser-extension/package.json 的版本）。 */
declare const __FTAI_BROWSER_EXTENSION_VERSION__: string;
declare const __FTAI_BROWSER_CHANNEL__: "dev" | "production";
declare const __FTAI_BASE_URL__: string;
declare const __FTAI_SENTRY_DSN__: string;
declare const __FTAI_UPDATE_FEED_URL__: string;
declare const __FTAI_ALLOW_SKIP_LOGIN__: boolean;
