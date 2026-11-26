/** 由 scripts/build/build-electron.mjs 的 esbuild define 注入，取自 package.json 与构建期环境变量。 */
declare const __APP_VERSION__: string;
declare const __FTAI_BROWSER_EXTENSION__: boolean;
declare const __FTAI_BROWSER_CHANNEL__: "dev" | "production";
declare const __FTAI_BASE_URL__: string;
declare const __FTAI_SENTRY_DSN__: string;
declare const __FTAI_UPDATE_FEED_URL__: string;
declare const __FTAI_ALLOW_SKIP_LOGIN__: boolean;
