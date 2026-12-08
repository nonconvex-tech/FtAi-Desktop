#!/usr/bin/env node
/**
 * 打包版电脑操控小程序：编译 release、组装成 `binaries/FtAi Computer Use.app`，由 scripts/package/prepare-binaries.mjs
 * 在打包前调用，随安装包分发到 Resources/binaries。
 *
 * - 在 `apps/computer-use/` 目录里跑 cargo，让那里的 rust-toolchain.toml 钉住的工具链生效；
 *   编译产物路径以 Cargo 返回的 executable 为准，兼容 target triple 与 CARGO_TARGET_DIR。
 * - 应用包定义取 `apps/computer-use/helper/bundle/release/`，版本号按 Cargo 工作区版本改写；图标是小程序自己的
 *   （同目录的 icon.icns，由 `bundle/icon/build.sh` 从 SVG 生成），系统设置的授权列表里显示它。
 * - 不在这里签名：electron-builder 会无条件带 `--force` 重签，先签一遍只会被覆盖。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workspaceDir = join(rootDir, "apps/computer-use");
const bundleResources = join(workspaceDir, "helper/bundle/release");
const appName = "FtAi Computer Use.app";
const executableName = "ftai-computer-use";
const targetApp = join(rootDir, "binaries", appName);
const targetWinExe = join(rootDir, "binaries", `${executableName}.exe`);
/**
 * 小程序的图标，相对仓库根目录。不复用 FtAi Desktop 的：两个程序在系统设置的授权列表里挨着出现，图标一样分不出谁是谁。
 */
const iconSource = "apps/computer-use/helper/bundle/release/icon.icns";
/** 图标在应用包 Contents/Resources 下的文件名，与 Info.plist 的 CFBundleIconFile 一致。 */
const iconFile = "icon.icns";

/** 在 macOS 上产出 `.app`，在 Windows 上产出 `.exe`；编不出来时抛错，由调用方按打包模式决定降级还是中断。 */
export function prepareComputerUse() {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    rmSync(targetApp, { recursive: true, force: true });
    rmSync(targetWinExe, { force: true });
    return;
  }

  if (process.platform === "win32") {
    // 清理可能从 macOS 残留的 .app 目录，避免被打进 Windows 安装包。
    rmSync(targetApp, { recursive: true, force: true });
    try {
      const output = execFileSync(
        "cargo",
        [
          "build",
          "--manifest-path",
          "Cargo.toml",
          "-p",
          "cu-helper",
          "--bin",
          executableName,
          "--release",
          "--locked",
          "--message-format=json-render-diagnostics",
        ],
        { cwd: workspaceDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 },
      );
      const artifact = output
        .trim()
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
        .find(
          (message) =>
            message.reason === "compiler-artifact" &&
            message.target?.name === executableName &&
            message.executable,
        );
      if (!artifact) throw new Error("computer_use_artifact_missing");
      mkdirSync(dirname(targetWinExe), { recursive: true });
      rmSync(targetWinExe, { force: true });
      copyFileSync(artifact.executable, targetWinExe);
      const version = workspaceVersion();
      console.log(`电脑操控小程序已就绪：${targetWinExe}（版本 ${version}）`);
    } catch (error) {
      rmSync(targetWinExe, { force: true });
      throw error;
    }
    return;
  }

  rmSync(targetWinExe, { force: true });

  try {
    // cwd 给工作区目录：--manifest-path 只是相对它解析，工具链按 cwd 下的 rust-toolchain.toml 选。
    const output = execFileSync(
      "cargo",
      [
        "build",
        "--manifest-path",
        "Cargo.toml",
        "-p",
        "cu-helper",
        "--bin",
        executableName,
        "--release",
        // 按 Cargo.lock 走，不让构建静默改锁文件。
        "--locked",
        "--message-format=json-render-diagnostics",
      ],
      { cwd: workspaceDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 },
    );
    const artifact = output
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line))
      .find(
        (message) =>
          message.reason === "compiler-artifact" &&
          message.target?.name === executableName &&
          message.executable,
      );
    if (!artifact) throw new Error("computer_use_artifact_missing");

    const version = workspaceVersion();
    assembleComputerUseApp({ targetApp, executable: artifact.executable, version });
    console.log(`电脑操控小程序已就绪：${targetApp}（版本 ${version}）`);
  } catch (error) {
    // 失败时清掉上一轮留下的旧包：旧包留着就会被 electron-builder 打进安装包，用户装到的是上一版小程序。
    // 宁可不打包（宿主按「没装」处理），也不要打一个陈旧的包。是否继续由调用方按 debug/release 决定。
    rmSync(targetApp, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 把编好的可执行文件组装成应用包 `targetApp`（整包重建）：Info.plist、中英文显示名、图标与主程序，
 * 版本号改写成 `version`。
 */
export function assembleComputerUseApp({ targetApp, executable, version }) {
  // 整包先删再建：上一次的产物里可能留着已删掉的语言或可执行文件，原地覆盖会混进去。
  rmSync(targetApp, { recursive: true, force: true });
  mkdirSync(join(targetApp, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(targetApp, "Contents/Resources"), { recursive: true });
  copyFileSync(join(bundleResources, "Info.plist"), join(targetApp, "Contents/Info.plist"));
  for (const locale of ["en.lproj", "zh-Hans.lproj"]) {
    cpSync(join(bundleResources, locale), join(targetApp, "Contents/Resources", locale), { recursive: true });
  }
  copyFileSync(join(rootDir, iconSource), join(targetApp, "Contents/Resources", iconFile));
  const bundledExecutable = join(targetApp, "Contents/MacOS", executableName);
  copyFileSync(executable, bundledExecutable);
  chmodSync(bundledExecutable, 0o755);

  for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
    execFileSync("plutil", ["-replace", key, "-string", version, join(targetApp, "Contents/Info.plist")]);
  }
}

/** Cargo 工作区的版本号（`[workspace.package]` 的 `version`）。 */
function workspaceVersion() {
  const manifest = readFileSync(join(workspaceDir, "Cargo.toml"), "utf8");
  const section = manifest.split(/^\[workspace\.package\]$/m)[1]?.split(/^\[/m)[0] ?? "";
  const match = section.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) {
    throw new Error("Cargo.toml 的 [workspace.package] 里找不到 version");
  }
  return match[1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareComputerUse();
}
