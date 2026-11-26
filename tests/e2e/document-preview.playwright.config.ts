import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default defineConfig({
  testDir: ".",
  testMatch: ["document-preview.spec.ts", "tool-result-images.spec.ts", "office-edge.spec.ts"],
  outputDir: join(tmpdir(), "ftai-document-preview-results"),
  workers: 1,
  timeout: 60_000,
  use: { channel: process.platform === "win32" ? "msedge" : "chrome", headless: true },
});
