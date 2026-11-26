// 让 npm scripts 不再绑定具体 shell：Windows 上用 pwsh 执行同名的 .ps1，
// 其余平台沿用 bash 执行同名的 .sh（这些 .sh 目前只支持 macOS）。
// 这样 prepare:officecli 在两种平台上都能直接跑，不会因为 Windows 上找不到 bash 而失败。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args) {
  return spawnSync(command, args, { stdio: "inherit" });
}

/**
 * 按当前平台执行 scripts/ 下同名脚本的 .ps1 或 .sh 版本。
 *
 * @param {string} name 相对 scripts/ 的脚本路径、不带扩展名，例如 "package/prepare-officecli"
 * @param {string[]} [args] 透传给脚本的额外参数
 */
export function runPlatformScript(name, args = []) {
  const scriptPath = join(SCRIPT_DIR, name);
  let result;
  if (process.platform === "win32") {
    result = run("pwsh", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `${scriptPath}.ps1`, ...args]);
    // 优先 PowerShell Core（pwsh），缺失时回退系统自带 powershell.exe（5.1）。
    // 两个解释器都支持脚本用到的 Get-FileHash / Expand-Archive / Invoke-WebRequest。
    if (result.error && result.error.code === "ENOENT") {
      result = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `${scriptPath}.ps1`, ...args]);
    }
  } else {
    result = run("bash", [`${scriptPath}.sh`, ...args]);
  }
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
