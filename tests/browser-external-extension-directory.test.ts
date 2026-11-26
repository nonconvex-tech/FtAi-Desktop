import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveExtensionDirectory } from "../apps/electron/main/browser/external/extension-directory";

/**
 * 合并 main（2026-09-30）：设置页安装引导要显示扩展目录的绝对路径。
 * 开发版主进程从仓库里的 dist-electron/main 启动，往上两级是仓库根；正式安装包里没有仓库，不给路径。
 */
describe("主进程定位扩展目录", () => {
  let root: string;
  let mainDir: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ftai-extension-dir-"));
    mainDir = join(root, "dist-electron/main");
    mkdirSync(mainDir, { recursive: true });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const markRepo = () => { mkdirSync(join(root, "apps/browser-extension"), { recursive: true }); writeFileSync(join(root, "apps/browser-extension/build.mjs"), ""); };

  it("开发版入口往上两级是仓库根，按档位给出 apps/browser-extension/dist 下的目录", () => {
    markRepo();
    expect(resolveExtensionDirectory("dev", mainDir)).toBe(join(root, "apps/browser-extension/dist/dev"));
    expect(resolveExtensionDirectory("production", mainDir)).toBe(join(root, "apps/browser-extension/dist/production"));
  });

  it("扩展还没构建过（dist 不存在）也照样给出路径", () => {
    markRepo();
    expect(existsSync(join(root, "apps/browser-extension/dist"))).toBe(false);
    expect(resolveExtensionDirectory("dev", mainDir)).toBe(join(root, "apps/browser-extension/dist/dev"));
  });

  it("找不到仓库标记（正式安装包）时不给路径", () => {
    expect(resolveExtensionDirectory("dev", mainDir)).toBeUndefined();
    // 只有 extension 目录、没有构建脚本，也不算仓库
    mkdirSync(join(root, "apps/browser-extension"), { recursive: true });
    expect(resolveExtensionDirectory("dev", mainDir)).toBeUndefined();
  });
});
