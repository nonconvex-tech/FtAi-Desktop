#!/usr/bin/env node
/**
 * 电脑操控小程序的开发版：编译、组装应用包、签名、安装，一条命令完成（`pnpm dev:computer-use`）。
 *
 * - 带 `dev-peer` 编出小程序（调用方核对放宽为同一用户），连同自测客户端 `cu-cli` 一起编。
 *   在 `apps/computer-use/` 目录里跑 cargo，让那里的 rust-toolchain.toml 钉住的工具链生效。
 * - 组装应用包：Info.plist 与两种语言的显示名取 `apps/computer-use/helper/bundle/dev/`，版本号取 Cargo 工作区版本。
 * - 签名：`FTAI_CU_SIGN_IDENTITY` 指定证书（`security find-identity -p codesigning` 里的名称或哈希）；
 *   没设就从 `security find-identity -p codesigning` 的输出里找名字含 `FtAi CU Dev` 的开发证书；
 *   都没有才 ad-hoc 签名。ad-hoc 签名每重编一次，系统就把它当成新程序，辅助功能与屏幕录制要重新授权。
 * - 安装到 `~/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app`。系统授权按应用包的
 *   位置与签名记，固定位置才能沿用；临时目录里的应用加不进「辅助功能」列表（原型实测）。
 *   文件名带 Dev：系统设置与授权弹框里显示的是它，要能与正式版区分。同目录里本脚本早先装的旧名字
 *   `FtAi Computer Use.app` 会被删掉。
 * - 签名要求（`codesign -d -r-` 的 designated requirement）与上次装的不同时，提示先清掉旧签名的
 *   授权记录：系统按签名要求记授权，要求变了（ad-hoc 与证书互换、换了证书、ad-hoc 重编）旧记录就对不上，
 *   授权打开后小程序仍读不到。只提示，不替用户执行。
 * - 结束正在跑的旧实例（只结束装在上面这个位置的开发版，含旧名字的，不碰正式版与测试拉起的进程），
 *   下一次调用（如 `cu-cli hello`）会拉起新装的这一版。
 *
 * 只用 Node 内置模块。只支持 macOS。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pickSignIdentity } from "../lib/sign-identity.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workspaceDir = join(rootDir, "apps/computer-use");
const bundleResources = join(workspaceDir, "helper/bundle/dev");
const appName = "FtAi Computer Use Dev.app";
/** 早先的应用包文件名（与正式版同名，系统设置里分不出来），本脚本装的旧产物。 */
const legacyAppName = "FtAi Computer Use.app";
const executableName = "ftai-computer-use";
const installDir = join(homedir(), "Library/Application Support/FtAi Computer Use Dev");
const installedApp = join(installDir, appName);
const legacyApp = join(installDir, legacyAppName);
const installedExecutable = join(installedApp, "Contents/MacOS", executableName);
const legacyExecutable = join(legacyApp, "Contents/MacOS", executableName);

/** 旧实例收到 SIGTERM 后最多等多久（它会删 socket、把改过的 AX 开关关回去）。 */
const STOP_WAIT_MS = 3000;

if (process.platform === "win32") {
  console.log("编译 Windows 电脑操控小程序（dev-peer）与 cu-cli …");
  execFileSync(
    "cargo",
    [
      "build",
      "-p",
      "cu-helper",
      "-p",
      "cu-cli",
      "--features",
      "cu-helper/dev-peer",
      "--bin",
      executableName,
      "--bin",
      "cu-cli",
    ],
    { cwd: workspaceDir, stdio: "inherit" },
  );
  const targetDir = process.env.CARGO_TARGET_DIR
    ? resolve(workspaceDir, process.env.CARGO_TARGET_DIR)
    : join(workspaceDir, "target");
  const builtExe = join(targetDir, "debug", `${executableName}.exe`);
  const cliPath = join(targetDir, "debug", "cu-cli.exe");
  if (!existsSync(builtExe)) {
    throw new Error(`没找到编译产物：${builtExe}`);
  }
  const winInstallDir = join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "FtAi Computer Use Dev",
  );
  const installedExe = join(winInstallDir, `${executableName}.exe`);
  // 停掉已在运行的旧开发版实例，免得 Windows 文件占用导致无法替换可执行文件。
  spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Get-Process -Name '${executableName}' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${installedExe.replace(/'/g, "''")}' } | Stop-Process -Force`,
    ],
    { stdio: "ignore" },
  );
  mkdirSync(winInstallDir, { recursive: true });
  copyFileSync(builtExe, installedExe);
  const version = workspaceVersion();
  console.log(`已安装：${installedExe}（版本 ${version}）`);
  console.log(
    [
      "",
      "自测：",
      `  "${cliPath}" hello`,
      `  "${cliPath}" permissions`,
      `  "${cliPath}" apps`,
      "日志：%APPDATA%\\FtAi Desktop\\logs\\<日期>-computer-use.log",
    ].join("\n"),
  );
  process.exit(0);
}

if (process.platform !== "darwin") {
  console.error("dev:computer-use 只支持 macOS 与 Windows。");
  process.exit(1);
}

// ---------- 编译 ----------

console.log("编译小程序（dev-peer）与 cu-cli …");
// `--bin` 作用于所有选中的包：两个可执行文件都要点名，否则 cu-cli 不会被编。
execFileSync(
  "cargo",
  [
    "build",
    "-p",
    "cu-helper",
    "-p",
    "cu-cli",
    "--features",
    "cu-helper/dev-peer",
    "--bin",
    executableName,
    "--bin",
    "cu-cli",
  ],
  { cwd: workspaceDir, stdio: "inherit" },
);
// 尊重外部指定的编译目录（相对路径按工作区目录解析，与 cargo 一致）。
const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(workspaceDir, process.env.CARGO_TARGET_DIR)
  : join(workspaceDir, "target");
const builtExecutable = join(targetDir, "debug", executableName);
const cliPath = join(targetDir, "debug", "cu-cli");
if (!existsSync(builtExecutable)) {
  throw new Error(`没找到编译产物：${builtExecutable}`);
}

// ---------- 组装应用包 ----------

const stagingApp = join(targetDir, "dev-app", appName);
rmSync(stagingApp, { recursive: true, force: true });
mkdirSync(join(stagingApp, "Contents/MacOS"), { recursive: true });
mkdirSync(join(stagingApp, "Contents/Resources"), { recursive: true });
copyFileSync(join(bundleResources, "Info.plist"), join(stagingApp, "Contents/Info.plist"));
for (const locale of ["en.lproj", "zh-Hans.lproj"]) {
  cpSync(join(bundleResources, locale), join(stagingApp, "Contents/Resources", locale), { recursive: true });
}
copyFileSync(builtExecutable, join(stagingApp, "Contents/MacOS", executableName));

const version = workspaceVersion();
for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
  execFileSync("plutil", ["-replace", key, "-string", version, join(stagingApp, "Contents/Info.plist")]);
}

// ---------- 签名 ----------

/** codesign 的 ad-hoc 身份。 */
const AD_HOC_IDENTITY = "-";

const identity = resolveSignIdentity();
if (identity !== AD_HOC_IDENTITY) {
  console.log(`用证书「${identity}」签名 …`);
} else {
  console.log(
    "没找到 FtAi CU Dev 证书，用 ad-hoc 签名。\n" +
      "  提示：ad-hoc 签名每重编一次，系统就把它当成新程序，辅助功能与屏幕录制要重新授权；\n" +
      "  把本机的开发证书装进钥匙串（security find-identity -p codesigning 里能查到），或设 FTAI_CU_SIGN_IDENTITY，可以沿用授权。",
  );
}
execFileSync("codesign", ["--force", "--sign", identity, stagingApp], { stdio: "inherit" });

// 上次装的签名要求：新名字的包优先，没有就看旧名字的包（改名后第一次跑）。
const previousRequirement = designatedRequirementOf(
  existsSync(installedApp) ? installedApp : legacyApp,
);
const newRequirement = designatedRequirementOf(stagingApp);

// ---------- 安装 ----------

mkdirSync(installDir, { recursive: true });
rmSync(installedApp, { recursive: true, force: true });
if (existsSync(legacyApp)) {
  rmSync(legacyApp, { recursive: true, force: true });
  console.log(`已删除旧名字的开发版：${legacyApp}`);
}
// ditto 原样拷贝应用包（含签名用到的扩展属性），cp 不保证。
execFileSync("ditto", [stagingApp, installedApp]);
execFileSync("codesign", ["--verify", "--strict", installedApp]);
console.log(`已安装：${installedApp}（版本 ${version}）`);

// ---------- 结束旧实例 ----------

const stopped = await stopOldInstances();
console.log(stopped > 0 ? `已结束 ${stopped} 个旧实例。` : "没有正在跑的旧实例。");

if (previousRequirement && newRequirement && previousRequirement !== newRequirement) {
  const bundleId = execFileSync(
    "plutil",
    ["-extract", "CFBundleIdentifier", "raw", join(installedApp, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  console.log(
    [
      "",
      "注意：签名要求变了。",
      `  上次：${previousRequirement}`,
      `  这次：${newRequirement}`,
      "系统会残留旧签名的授权记录，授权打开后小程序可能仍读不到。请先自己运行下面两条命令清掉旧记录，再重新授权：",
      `  tccutil reset Accessibility ${bundleId}`,
      `  tccutil reset ScreenCapture ${bundleId}`,
    ].join("\n"),
  );
}

console.log(
  [
    "",
    "自测：",
    `  ${cliPath} hello`,
    `  ${cliPath} permissions`,
    `  ${cliPath} apps`,
    "日志：~/Library/Logs/FtAi Desktop/<日期>-computer-use.log",
  ].join("\n"),
);

/**
 * 签名身份：显式设了 `FTAI_CU_SIGN_IDENTITY` 就用它；否则从钥匙串里找名字含 `FtAi CU Dev` 的开发证书；
 * 都拿不到才 ad-hoc。证书签名能让系统授权在重编后继续沿用，ad-hoc 每编一次都要重新授权。
 */
function resolveSignIdentity() {
  const configured = process.env.FTAI_CU_SIGN_IDENTITY?.trim();
  if (configured) return configured;
  return detectSignIdentity() ?? AD_HOC_IDENTITY;
}

/** 探测本机的开发证书。钥匙串读不到、系统没有 security 命令时按没探测到处理，不中断安装。 */
function detectSignIdentity() {
  try {
    const output = execFileSync("security", ["find-identity", "-p", "codesigning"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return pickSignIdentity(output);
  } catch (error) {
    // 「探测失败」和「确实没有 FtAi CU Dev 证书」必须能区分：锁屏、钥匙串被锁、security 命令缺失
    // 都会走到这里，若静默返回 undefined，用户只会看到「没找到证书，用 ad-hoc 签名」，
    // 以为是证书没装，实际是钥匙串读不了。原始错误要露出来，才查得到真正的原因。
    console.warn(
      `[dev:computer-use] 读取钥匙串失败，无法确认有没有开发证书：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * 应用包的签名要求（`designated => …` 之后的部分）；不存在或读不出为 null。
 * 系统按它记授权：证书签名是「包名 + 证书」，ad-hoc 签名是这一次编译的哈希。
 */
function designatedRequirementOf(app) {
  if (!existsSync(app)) {
    return null;
  }
  const result = spawnSync("codesign", ["-d", "-r-", app], { encoding: "utf8" });
  if (result.status !== 0) {
    return null;
  }
  // ad-hoc 签名的要求是系统推出来的隐式要求，输出里前面带「# 」。
  const requirement = `${result.stdout}\n${result.stderr}`.match(/^(?:# )?designated => (.+)$/m);
  return requirement ? requirement[1].trim() : null;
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

/**
 * 结束装在开发版位置的旧实例（新旧两个文件名的都算）：先 SIGTERM 让它正常收尾，等不到再 SIGKILL。
 * 只按安装位置的可执行文件路径匹配，正式版与测试拉起的进程（路径不同）不受影响。
 */
async function stopOldInstances() {
  const pids = [...new Set([...findInstances(installedExecutable), ...findInstances(legacyExecutable)])];
  for (const pid of pids) {
    signal(pid, "SIGTERM");
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && pids.some(isAlive)) {
    await new Promise((done) => setTimeout(done, 100));
  }
  for (const pid of pids.filter(isAlive)) {
    console.warn(`旧实例 ${pid} 没有按时退出，强制结束。`);
    signal(pid, "SIGKILL");
  }
  return pids.length;
}

function findInstances(executable) {
  // pgrep -f 的模式是扩展正则：把路径里的特殊字符转义成字面量。
  const pattern = `^${executable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
  try {
    const output = execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" });
    return output
      .split("\n")
      .map((line) => Number.parseInt(line, 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch (error) {
    // pgrep 没找到匹配时退出码为 1。
    if (error.status === 1) {
      return [];
    }
    throw error;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // 进程恰好已经退出。
  }
}
