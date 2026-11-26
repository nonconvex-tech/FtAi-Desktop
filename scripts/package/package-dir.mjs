#!/usr/bin/env node
/**
 * `pnpm package:dir` 的最后一步：调 electron-builder 打目录包，**不签名**。
 *
 * 为什么不签名：本机装了电脑操控开发版用的自签证书（`FtAi CU Dev`）后，electron-builder 会自动
 * 选中它去签整个应用。自签证书没有 Team ID，而 Electron Framework 带着 Electron 自己的
 * Team ID，hardened runtime 下 dyld 判定「different Team IDs」拒绝加载，包直接起不来。
 * 目录包只用于本地验证，签名对它没有意义。正式包走 `package:mac` 与 CI 的 `CSC_LINK`，
 * 全部代码用 Developer ID 统一重签，不受影响。
 *
 * 写成 Node 脚本而不是在 npm scripts 里写 `VAR=value cmd`：后者只在 Unix shell 下有效，
 * 而 `package:dir` 在 Windows 上也要能跑。
 *
 * 目录包**验不了电脑操控**：正式版小程序只认 Developer ID 团队签名的对端，目录包没签名，
 * 「宿主连上小程序 socket」这一步在那里必然失败（返回 `peer_rejected`）。要验证电脑操控的打包
 * 形态，用 `package:mac` 配 `CSC_LINK`，或直接用 CI 出的正式包——不要拿目录包上这一步失败报「验过了」。
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 以脚本自身的位置推仓库根，而不是当前工作目录：从别处调起（IDE、子目录）也要能找到配置。
const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../..");

// 直接起 electron-builder 自己的 CLI 入口，不用 shell 启动裸命令名：
// Windows 上 `electron-builder` 是 .cmd，带 shell 传 args 会触发 Node 的 DEP0190 弃用警告；
// 走 `node <cli.js>` 三平台一致，也不必给参数做 shell 转义。
const require = createRequire(import.meta.url);
const electronBuilderCli = require.resolve("electron-builder/out/cli/cli.js");

const result = spawnSync(process.execPath, [electronBuilderCli, "--dir"], {
  cwd: rootDir,
  stdio: "inherit",
  // 关掉证书自动发现，electron-builder 会跳过整个签名步骤。
  env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
});
// spawn 本身失败时 status 是 null，`?? 1` 会把它当成普通失败静默退出；这里先报出原因。
if (result.error) {
  console.error(`electron-builder 启动失败：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
