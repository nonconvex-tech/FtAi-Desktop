import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";
import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("./package.json");

export default defineConfig({
  // 与 packages/client/app/vite.config.ts / scripts/build/build-electron.mjs 对齐，源码里可直接引用。
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __FTAI_BROWSER_EXTENSION__: JSON.stringify(process.env.FTAI_BROWSER_EXTENSION !== "0"),
    __FTAI_BROWSER_CHANNEL__: JSON.stringify(process.env.FTAI_BROWSER_CHANNEL === "production" ? "production" : "dev"),
    __FTAI_BASE_URL__: JSON.stringify(process.env.VITE_FTAI_BASE_URL || "https://ftai.chat"),
  },

  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./packages/client/app/src/client", import.meta.url)),
      "@shared": fileURLToPath(new URL("./packages/shared", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // 前端逻辑测试不渲染 DOM，默认 node 环境即可；需要 DOM 的组件测试再单独标注。
    environment: "node",
    // Node 25 起默认开启内置的 localStorage，没给 --localstorage-file 时不可用，却会盖住 jsdom 提供的那一份；
    // 测试进程里关掉它，让 jsdom 环境的 localStorage 在各版本 Node 上一致。
    execArgv: ["--no-experimental-webstorage"],
    // 有一批测试要拉起子进程跑构建/发布脚本，CI runner 并发跑多个 job 时它们轻易超过
    // vitest 默认的 5s；这些用例本身在空载机器上只要一两秒，放宽上限不会掩盖真卡死。
    testTimeout: 30_000,
  },
});
