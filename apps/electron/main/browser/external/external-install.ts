import { execFile, spawn, type ExecFileException } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import channels from "../../../../browser-extension/channels.json";
import {
  ExternalBrowserError,
  isRecord,
  type ExternalInstallResult,
  type ExternalRestartResult,
} from "@shared/browser/external/protocol";
import type { BrowserChannel } from "./channel";
import { chromeProfileDirectories, defaultChromeDirectory } from "./extension-status";
import { windowsRegistry, type WindowsRegistry } from "./win-registry";

/**
 * 外部安装（macOS 与 Windows、正式档、Google Chrome）：
 * - macOS 往 Chrome 的 External Extensions 目录写一份指向应用商店的清单；
 * - Windows 往注册表 `HKCU\Software\Google\Chrome\Extensions\<扩展 ID>` 写入 `update_url`；
 * Chrome 下次启动时读到它，从商店下载扩展并提示用户启用（参考 Claude 桌面端的做法）。
 * 用户在 Chrome 里移除过这个扩展时，Chrome 记在配置文件的 `extensions.external_uninstalls` 里、不再按清单安装；
 * FtAi 不清除这条记录，检测到就改为引导去应用商店。清单/注册表项写下后从不删除（关开关、退出都不删）。
 */

/** Chrome 应用商店的更新地址：清单与注册表只写它，Chrome 据此从商店下载扩展。 */
const WEB_STORE_UPDATE_URL = "https://clients2.google.com/service/update2/crx";
const WINDOWS_EXTERNAL_EXTENSIONS_REG_ROOT = "HKCU\\Software\\Google\\Chrome\\Extensions";

/** Windows 注册表里本档位外部扩展的键路径（64 位与 32 位 Chrome 均识别 HKCU\Software\Google\Chrome\Extensions）。 */
export function windowsExternalExtensionRegistryKey(channel: BrowserChannel): string {
  return `${WINDOWS_EXTERNAL_EXTENSIONS_REG_ROOT}\\${channels[channel].extensionId}`;
}

/** 清单内容：只有应用商店的更新地址。 */
export function externalManifest(): { external_update_url: string } {
  return { external_update_url: WEB_STORE_UPDATE_URL };
}

/** 一份 Chrome 配置（已解析的 Preferences / Secure Preferences）里是否记着用户移除过这个扩展。 */
export function removedInPreferences(preferences: unknown, extensionId: string): boolean {
  if (!isRecord(preferences) || !isRecord(preferences.extensions)) return false;
  // Chrome 把移除过的外部扩展 ID 记成数组；不是数组的写法都不认，免得把字符串的子串匹配当成记录
  const uninstalls = preferences.extensions.external_uninstalls;
  return Array.isArray(uninstalls) && uninstalls.includes(extensionId);
}

/**
 * 本机 Chrome 的任一配置里是否记着用户移除过当前档位的扩展。
 * 扫描范围与扩展检测相同：Chrome 根目录本身加它下面每个一级子目录。
 * 只读：`Secure Preferences` 与 `Preferences` 任一记着就算；读不了、解析不了的文件跳过，不影响其余文件。
 */
export async function removedFromChrome(options: { channel: BrowserChannel; chromeDirectory?: string }): Promise<boolean> {
  const id = channels[options.channel].extensionId;
  const profiles = await chromeProfileDirectories(options.chromeDirectory ?? defaultChromeDirectory());
  for (const profile of profiles) {
    for (const name of ["Secure Preferences", "Preferences"]) {
      let preferences: unknown;
      try {
        preferences = JSON.parse(await readFile(join(profile, name), "utf8"));
      } catch { continue; }
      if (removedInPreferences(preferences, id)) return true;
    }
  }
  return false;
}

/** 当前档位扩展的外部安装清单：`<Chrome 根目录>/External Extensions/<扩展 ID>.json`。 */
export function externalManifestPath(channel: BrowserChannel, chromeDirectory?: string): string {
  return join(chromeDirectory ?? defaultChromeDirectory(), "External Extensions", `${channels[channel].extensionId}.json`);
}

/** 外部安装记录在不在（macOS 查清单文件，Windows 查 HKCU 注册表 `update_url`）：在而扩展还没装上，说明已登记、等 Chrome 重启后安装。 */
export async function externalManifestExists(
  channel: BrowserChannel,
  chromeDirectory?: string,
  options?: { platform?: NodeJS.Platform; registry?: WindowsRegistry },
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    const registry = options?.registry ?? windowsRegistry;
    const value = await registry.getValue(windowsExternalExtensionRegistryKey(channel), "update_url").catch(() => null);
    return value === WEB_STORE_UPDATE_URL;
  }
  try {
    return (await stat(externalManifestPath(channel, chromeDirectory))).isFile();
  } catch {
    return false;
  }
}

async function writeExternalManifest(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // 先写临时文件再改名：改名是原子替换，Chrome 恰好这时启动也读不到写了一半的清单；临时文件不以 .json 结尾，不会被当成清单
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(externalManifest())}\n`);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface ExternalInstallOptions {
  channel: BrowserChannel;
  /** 本机有没有 Google Chrome：由调用方按打开 Chrome 页面的同一办法查找。 */
  chromeInstalled: () => boolean;
  /** 扩展是否已经装上（已握手连上，或磁盘上检测到）。 */
  extensionInstalled: () => Promise<boolean>;
  /** Chrome 根目录；缺省为当前用户的 Chrome 数据目录。 */
  chromeDirectory?: string;
  /** 目标平台；缺省为当前平台。 */
  platform?: NodeJS.Platform;
  /** Windows 注册表读写适配器；测试可注入内存桩。 */
  registry?: WindowsRegistry;
}

/**
 * 「安装到 Chrome」：依次检查后写清单（macOS）或写 HKCU 注册表 `update_url`（Windows）。写失败时抛出原始错误，由调用方转成稳定错误码。
 * 顺序：没有 Chrome 时后面都无从谈起；已经装上就不必写；移除过的 Chrome 不会按清单安装，写了也白写，改为引导去应用商店。
 */
export async function installToChrome(options: ExternalInstallOptions): Promise<ExternalInstallResult> {
  if (!options.chromeInstalled()) return "chrome_missing";
  if (await options.extensionInstalled()) return "already_installed";
  if (await removedFromChrome({ channel: options.channel, chromeDirectory: options.chromeDirectory })) return "removed";
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const registry = options.registry ?? windowsRegistry;
    await registry.setValue(windowsExternalExtensionRegistryKey(options.channel), WEB_STORE_UPDATE_URL, "update_url");
    return "written";
  }
  await writeExternalManifest(externalManifestPath(options.channel, options.chromeDirectory));
  return "written";
}

/** 退出与「是否在运行」都按这个包名找 Chrome，Beta、Canary 等其他版本不受影响。 */
const CHROME_BUNDLE_ID = "com.google.Chrome";
/** Chrome 主进程的进程名（Helper 进程名更长，按精确匹配不会混进来）。 */
const CHROME_PROCESS_NAME = "Google Chrome";
/** 等 Chrome 退出的上限：取自 Claude 桌面端（产品约束）；到时还没退出就交给用户手动重启，不强制结束。 */
const QUIT_TIMEOUT_MS = 20_000;
/** 轮询 Chrome 是否已退出的间隔：无依据，取一个感觉不到延迟、又不频繁起子进程的值。 */
const QUIT_POLL_MS = 500;

/**
 * 子进程失败记一条 warn（只进日志，不告警）：退出码或系统错误名、是否到时限被结束、错误输出，便于排查。
 * 这几条命令的参数与输出里只有 Chrome 的包名、进程名与路径，没有凭据。
 */
function warnCommandFailed(event: string, error: ExecFileException, stderr: string): void {
  console.warn(`[ExternalBrowser] ${event}`, {
    code: error.code,
    signal: error.signal ?? undefined,
    killed: error.killed,
    stderr: stderr.trim(),
  });
}

/** 当前进程的 Windows 登录会话号（仅计算一次）；用于隔离多用户/远程桌面机器上其他用户的 Chrome。 */
let cachedWindowsSessionId: Promise<string | null> | undefined;

function currentWindowsSessionId(): Promise<string | null> {
  if (cachedWindowsSessionId) return cachedWindowsSessionId;
  cachedWindowsSessionId = new Promise((resolve) => {
    execFile(
      "tasklist.exe",
      ["/FI", `PID eq ${process.pid}`, "/FO", "CSV", "/NH"],
      { windowsHide: true, encoding: "utf8", timeout: 2000 },
      (error, stdout) => {
        if (error) return resolve(null);
        const line = String(stdout).split(/\r?\n/).map((row) => row.trim()).find((row) => row.startsWith('"'));
        if (!line) return resolve(null);
        const fields = line.split('","').map((field) => field.replace(/^"|"$/g, ""));
        const session = fields[3]?.trim();
        resolve(session && /^\d+$/.test(session) ? session : null);
      },
    );
  });
  return cachedWindowsSessionId;
}

/**
 * 当前用户的 Chrome 主进程在不在。用 pgrep 而不是 AppleScript：它不发 Apple 事件，Chrome 没开时打开 Chrome 不会因为这一步
 * 弹出 macOS 的控制授权；开销也小，适合轮询。只看当前用户（同一台电脑上别的用户的 Chrome 不归 FtAi 管）。
 * pgrep 退出码 1 表示没有匹配；其余失败（查不了）记 warn 后抛出，由调用方按「不知道」处理。
 */
async function chromeRunning(): Promise<boolean> {
  if (process.platform === "win32") {
    const sessionId = await currentWindowsSessionId();
    const args = ["/FI", "IMAGENAME eq chrome.exe"];
    if (sessionId) args.push("/FI", `SESSION eq ${sessionId}`);
    args.push("/FO", "CSV", "/NH");
    return new Promise((resolve, reject) => {
      // 仅检查当前 Windows 会话中的 chrome.exe 进程，避免受其他登录会话影响。
      execFile(
        "tasklist.exe",
        args,
        { windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          if (error) {
            warnCommandFailed("chrome_running_check_failed", error, String(stderr));
            return reject(error);
          }
          const lines = String(stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          resolve(lines.some((line) => line.toLowerCase().startsWith('"chrome.exe"')));
        },
      );
    });
  }
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/pgrep", ["-x", "-U", String(userInfo().uid), CHROME_PROCESS_NAME], (error, _stdout, stderr) => {
      if (!error) resolve(true);
      else if (error.code === 1) resolve(false);
      else {
        warnCommandFailed("chrome_running_check_failed", error, stderr);
        reject(error);
      }
    });
  });
}

/**
 * 请 Chrome 正常退出（与在 Chrome 里选「退出」一样），等它退出。退出了为 true；时限内没退出、或命令失败而 Chrome
 * 还开着为 false。不强制结束 Chrome。
 */
async function quitChrome(): Promise<boolean> {
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  let failed = false;
  if (process.platform === "win32") {
    // 经 CloseMainWindow 仅向当前登录会话内的 Chrome 主窗口发送 WM_CLOSE 请求优雅退出（不带 /F 强杀，保留离开确认弹窗）。
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId; Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sid -and $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }",
      ],
      { timeout: QUIT_TIMEOUT_MS, windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error) return;
        failed = true;
        warnCommandFailed("chrome_quit_failed", error, String(stderr));
      },
    );
  } else {
    // osascript 给 Chrome 发退出事件。FtAi 没有为此申请发送 Apple 事件的签名权限，macOS 放不放行由系统决定：可能先问用户
    // （用户没点之前 osascript 一直等），也可能直接拒绝（osascript 马上失败）。不放行时 Chrome 还开着，交回 quit_timeout，
    // 由界面请用户手动重启。所以只给 osascript 到时限为止（到点结束的是 osascript 自己，不碰 Chrome），退没退出以 Chrome
    // 主进程还在不在为准。Chrome 卡在自己的退出确认（如网页的离开提示）时 osascript 照常返回，进程还在，等到时限再放弃。
    execFile(
      "/usr/bin/osascript",
      ["-e", `tell application id "${CHROME_BUNDLE_ID}" to quit`],
      { timeout: QUIT_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (!error) return;
        failed = true;
        warnCommandFailed("chrome_quit_failed", error, stderr);
      },
    );
  }
  while (Date.now() < deadline) {
    await delay(QUIT_POLL_MS);
    // 查不了时按还开着算，继续等到时限
    if (!(await chromeRunning().catch(() => true))) return true;
    // 退出命令已经失败而 Chrome 还开着：它不会再退出了，不必等满时限
    if (failed) return false;
  }
  return false;
}

async function openChrome(chromeApp: string): Promise<void> {
  try {
    if (process.platform === "win32") {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(chromeApp, [], { detached: true, stdio: "ignore" });
        child.once("error", (error) => {
          warnCommandFailed("chrome_open_failed", error as ExecFileException, "");
          reject(error);
        });
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", chromeApp], (error, _stdout, stderr) => {
        if (!error) return resolve();
        warnCommandFailed("chrome_open_failed", error, stderr);
        reject(error);
      });
    });
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}

async function runRestart(chromeApp: string): Promise<ExternalRestartResult> {
  let running: boolean;
  try {
    running = await chromeRunning();
  } catch {
    // 不知道 Chrome 开没开：贸然退出或打开都可能做错，交给用户手动重启
    return "quit_timeout";
  }
  if (!running) {
    await openChrome(chromeApp);
    return "launched";
  }
  if (!(await quitChrome())) return "quit_timeout";
  await openChrome(chromeApp);
  return "restarted";
}

/** 进行中的重启：同一时间只跑一次，连点或开关撤下又打开都不会让两次退出、打开交错。 */
let restarting: Promise<ExternalRestartResult> | undefined;

/**
 * 写好清单后重启 Chrome，让它读到清单：开着就请它退出再打开，没开就直接打开。
 * `chromeApp` 是 Chrome 应用的路径（由调用方查找）；打不开时抛 `chrome_open_failed`。
 */
export function restartChrome(chromeApp: string): Promise<ExternalRestartResult> {
  restarting ??= runRestart(chromeApp).finally(() => { restarting = undefined; });
  return restarting;
}
