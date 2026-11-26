import { readFileSync } from "node:fs";
import { test, expect } from "vitest";

test("Electron 打包配置具备 macOS 12+ 基线与安全加固配置", () => {
  const config = readFileSync("electron-builder.yml", "utf8");
  expect(config).toMatch(/minimumSystemVersion:\s*"12\.0"/);
  expect(config).toMatch(/hardenedRuntime:\s*true/);
  expect(config).toMatch(/schemes:\s*\n\s*-\s*ftai/);
  expect(config).toMatch(/category:\s*public\.app-category\.developer-tools/);
});

test("Electron 发布配置使用 HTTPS 发布源", () => {
  const config = readFileSync("electron-builder.yml", "utf8");
  expect(config).toMatch(/publish:\s*\n\s*provider:\s*generic\s*\n\s*url:\s*https:\/\//);
});
