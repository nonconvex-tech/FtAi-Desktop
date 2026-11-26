import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outputDir = process.env.FTAI_BROWSER_E2E_OUTPUT_DIR
  ?? join(tmpdir(), "ftai-browser-playwright-results");

export default defineConfig({
  testDir: ".",
  testMatch: "browser-webview.spec.ts",
  fullyParallel: false,
  workers: 1,
  // 启动一次应用在机器忙时要 30 秒以上，有的用例要启动两次
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir,
});
