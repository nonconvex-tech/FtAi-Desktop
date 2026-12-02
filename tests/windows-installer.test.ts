import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { findWindowsInstaller, windowsInstallerName } from "../scripts/package/windows-installer.mjs";

const requireFromUpdater = createRequire(createRequire(import.meta.url).resolve("electron-updater"));
const { load: loadYaml } = requireFromUpdater("js-yaml") as { load: (text: string) => Record<string, unknown> };

const APP = { productName: "FtAi Desktop", version: "0.13.0-rc.1" };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dirWith(...files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ftai-win-installer-"));
  dirs.push(dir);
  for (const file of files) writeFileSync(join(dir, file), "");
  return dir;
}

test("文件名与 electron-builder.yml 的 nsis.artifactName 一致", () => {
  const config = loadYaml(readFileSync("electron-builder.yml", "utf8")) as { nsis: { artifactName: string } };
  const expanded = config.nsis.artifactName
    .replace("${productName}", APP.productName)
    .replace("${version}", APP.version)
    .replace("${ext}", "exe");
  expect(windowsInstallerName(APP)).toBe(expanded);
});

test("只取当前版本的安装包，目录里别的版本不算", () => {
  const dir = dirWith("FtAi Desktop Setup 0.12.5.exe", "FtAi Desktop Setup 0.13.0-rc.1.exe");
  expect(findWindowsInstaller(dir, APP)).toBe(join(dir, "FtAi Desktop Setup 0.13.0-rc.1.exe"));
});
