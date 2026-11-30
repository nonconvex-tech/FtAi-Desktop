#!/usr/bin/env node
import { build } from "esbuild";
import { sentryEsbuildPlugin } from "@sentry/esbuild-plugin";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { copyMcpAppVendor } from "./copy-mcp-app-vendor.mjs";
import { copyArtifactRuntime } from "./copy-artifact-runtime.mjs";
import { browserExtensionDefines } from "../lib/browser-extension-build.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");
const { version } = createRequire(import.meta.url)("../../package.json");

// 更新决策接口在主进程调用（检查更新发生在登录之前，拿不到渲染层的配置），
// 基址与渲染层的 VITE_FTAI_BASE_URL 同源，构建时注入。
const FTAI_BASE_URL = process.env.VITE_FTAI_BASE_URL || "https://ftai.chat";
const FTAI_BROWSER_CHANNEL = process.env.FTAI_BROWSER_CHANNEL === "dev" ? "dev" : "production";
const FTAI_SENTRY_DSN = (process.env.FTAI_SENTRY_MAIN_DSN || process.env.FTAI_SENTRY_DSN || "").trim();
const FTAI_UPDATE_FEED_URL = (process.env.FTAI_UPDATE_FEED_URL || "").trim();
// 开源仓默认允许跳过登录（BYOK）；构建期显式设为 0/false 可关闭，运行时仍可由 FTAI_ALLOW_SKIP_LOGIN 覆写。
const FTAI_ALLOW_SKIP_LOGIN = !["0", "false"].includes((process.env.FTAI_ALLOW_SKIP_LOGIN || "").trim().toLowerCase());
const SENTRY_ORG = (process.env.SENTRY_ORG || "").trim();

// 没有 token 或 org 时（本地/开源构建）不装插件，编译照常进行，只是不上传符号。
// 单测也直接调用 buildMain/buildPreload 验证产物，这些产物不会发布，
// 在 CI 上白传一次符号要几十秒，足以把用例拖到超时，所以一并跳过。
const sentryPlugins = process.env.SENTRY_AUTH_TOKEN && SENTRY_ORG && !process.env.VITEST
  ? [
      sentryEsbuildPlugin({
        org: SENTRY_ORG,
        project: "ftai-desktop-main",
        authToken: process.env.SENTRY_AUTH_TOKEN,
        release: { name: `ftai-desktop@${version}` },
      }),
    ]
  : [];

export async function buildMain() {
  copyMcpAppVendor();
  copyArtifactRuntime();
  await build({
    entryPoints: [resolve(rootDir, "apps/electron/main/index.ts")],
    // @shared 别名与编译选项以主进程 tsconfig 为准，和 scripts/dev/typecheck.mjs 检查的是同一份配置。
    tsconfig: resolve(rootDir, "apps/electron/tsconfig.json"),
    outfile: resolve(rootDir, "dist-electron/main/index.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
    // release 字符串三端共用，统一取 package.json，避免运行时读到别的版本号。
    define: {
      __APP_VERSION__: JSON.stringify(version),
      // Chrome 扩展的下载目录与配套版本（下载地址不是 https 时构建失败），与开发版同一处计算
      ...browserExtensionDefines(),
      __FTAI_BROWSER_CHANNEL__: JSON.stringify(FTAI_BROWSER_CHANNEL),
      __FTAI_BASE_URL__: JSON.stringify(FTAI_BASE_URL),
      __FTAI_SENTRY_DSN__: JSON.stringify(FTAI_SENTRY_DSN),
      __FTAI_UPDATE_FEED_URL__: JSON.stringify(FTAI_UPDATE_FEED_URL),
      __FTAI_ALLOW_SKIP_LOGIN__: JSON.stringify(FTAI_ALLOW_SKIP_LOGIN),
    },
    sourcemap: true,
    plugins: sentryPlugins,
    // banner 里的 createRequire 是必需的：@sentry/node 依赖的 OpenTelemetry
    // 是 CJS，在 ESM 产物里靠它完成动态 require，去掉会导致主进程启动即崩。
    banner: {
      js: [
        'import { fileURLToPath as __fileURLToPath } from "node:url";',
        'import { dirname as __dirnameFunction } from "node:path";',
        'import { createRequire as __createRequire } from "node:module";',
        "const __filename = __fileURLToPath(import.meta.url);",
        "const __dirname = __dirnameFunction(__filename);",
        "const require = __createRequire(import.meta.url);",
      ].join("\n"),
    },
  });
}

export async function buildPreload() {
  await build({
    entryPoints: [resolve(rootDir, "apps/electron/preload/index.ts")],
    // @shared 别名与编译选项以主进程 tsconfig 为准，和 scripts/dev/typecheck.mjs 检查的是同一份配置。
    tsconfig: resolve(rootDir, "apps/electron/tsconfig.json"),
    outfile: resolve(rootDir, "dist-electron/preload/index.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
    plugins: sentryPlugins,
  });
}

export async function buildElectron() {
  const startTime = Date.now();
  console.log("[Electron Build] 正在编译 Main 与 Preload 模块...");
  await Promise.all([buildMain(), buildPreload()]);
  console.log(`[Electron Build] 编译完成 (耗时 ${Date.now() - startTime}ms)`);
}

// 若直接以 CLI 执行
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildElectron().catch((err) => {
    console.error("[Electron Build] 编译失败:", err);
    process.exit(1);
  });
}
