#!/usr/bin/env node
import { existsSync, mkdirSync, copyFileSync, chmodSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { prepareBrowserHost } from "./prepare-browser-host.mjs";
import { prepareComputerUse } from "./prepare-computer-use.mjs";
import { prepareRustHost } from "./prepare-rust-host.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");
const isWindows = process.platform === "win32";

// prepare:officecli 把各平台的下载件（officecli-<target>）放在这里，组装好的也放在这里
const targetBinDir = resolve(rootDir, "binaries");

/**
 * 组装与准备打入 Electron extraResources 的所有原生二进制工具：
 * 1. 编译 macOS / Windows 的 Chrome 原生消息宿主（ftai-browser-host / ftai-browser-host.exe）
 * 2. 拷贝匹配当前系统的 officecli
 * 3. 编译 Rust 宿主（ftai-rust-host，见 docs/architecture.md）
 * 4. 编译并组装 macOS / Windows 的电脑操控小程序（FtAi Computer Use.app / ftai-computer-use.exe）
 * 并设置 Unix 可执行权限 (chmod 755)。ripgrep 由宿主运行时里的 `@vscode/ripgrep` 提供，不在这里。
 */
export async function prepareBinaries(options = {}) {
  const isDebug = options.debug ?? false;
  console.log(`[Prepare Binaries] 开始准备原生二进制资产 (模式: ${isDebug ? "debug" : "release"})...`);

  if (!existsSync(targetBinDir)) {
    mkdirSync(targetBinDir, { recursive: true });
  }

  // 1. 随 macOS 与 Windows 分发 Chrome 原生消息宿主。
  prepareBrowserHost({ debug: isDebug });

  // 2. 准备 officecli（宿主插件 @ftai/plugin-documents 的 Office 工具与 pptx 预览都调它）
  const officecliExeName = isWindows ? "officecli.exe" : "officecli";
  const archMatch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const findOfficecli = () => {
    if (!existsSync(targetBinDir)) return null;
    const files = readdirSync(targetBinDir);
    const matchedFile = files.find((f) => f.startsWith("officecli-") && f.includes(archMatch))
      ?? files.find((f) => f.startsWith("officecli-"));
    return matchedFile ? join(targetBinDir, matchedFile) : null;
  };
  let officecliSource = findOfficecli();

  // 本机还没拉过时自动拉取，本地打包（package:dir）不必先单独跑 prepare:officecli
  if (!officecliSource) {
    console.log(`[Prepare Binaries] 执行 prepare:officecli 脚本拉取 officecli...`);
    execSync("node scripts/package/prepare-officecli.mjs", { stdio: "inherit", cwd: rootDir });
    officecliSource = findOfficecli();
  }

  if (officecliSource && existsSync(officecliSource)) {
    const officeTarget = join(targetBinDir, officecliExeName);
    copyFileSync(officecliSource, officeTarget);
    if (!isWindows) chmodSync(officeTarget, 0o755);
    console.log(`[Prepare Binaries] 已就绪: ${officeTarget}`);
  } else {
    console.warn(`[Prepare Binaries] 警告: 未能找到或生成 officecli 可执行文件，Office 文档工具与 pptx 预览将不可用`);
  }

  // 3. Rust 宿主：各平台都编
  prepareRustHost({ debug: isDebug });

  // 4. 电脑操控小程序：按打包模式决定失败怎么处理。
  //    debug 只警告：本地开发不该因为 cargo 环境问题卡住整条链路，少了它只影响电脑操控这一个功能。
  //    release 必须失败：正式包静默缺一个用户可见的功能，比构建失败更糟——用户装到的是个残版，
  //    而且构建日志里只有一条容易被忽略的警告。
  try {
    prepareComputerUse();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (isDebug) {
      console.warn(`[Prepare Binaries] 警告: 电脑操控小程序未能构建（${reason}），电脑操控将不可用`);
    } else {
      throw new Error(`电脑操控小程序未能构建（${reason}），正式包不能缺少它`, { cause: error });
    }
  }

  console.log(`[Prepare Binaries] 所有原生二进制已组装至 ${targetBinDir}`);
}

// CLI 执行入口
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const isDebug = process.argv.includes("--debug");
  prepareBinaries({ debug: isDebug }).catch((err) => {
    console.error("[Prepare Binaries] 执行失败:", err);
    process.exit(1);
  });
}
