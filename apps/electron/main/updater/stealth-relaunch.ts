/**
 * 无感自动更新重启（stealth-relaunch）的状态快照、熔断计数与跨平台权限探测。
 *
 * 设计意图：
 * 1. `stealth-relaunch.json` 记录重启前窗口几何、可见态与当前页面，新进程在 `app.whenReady()` 前同步消费并删除，
 *    避免静默升级后窗口突然弹到前台抢占焦点或重置位置。
 * 2. 若在停宿主/退出窗口期间用户主动点了 Dock、托盘或快捷方式，通过 `promoteStealthMarkerToForeground`
 *    把模式改写为 `nav_only`，确保新进程启动后乖乖切回前台。
 * 3. `stealth-update-state.json` 按目标版本统计静默安装未生效次数，同一版本连续失败 2 次即熔断，
 *    防止被杀软或文件锁阻断后陷入反复静默重启死循环。
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const STEALTH_MARKER_FILE = "stealth-relaunch.json";
export const STEALTH_STATE_FILE = "stealth-update-state.json";

/** Marker 有效期：超过 5 分钟视为过期（如安装器中途放弃、用户关机后隔天开机），不再静默隐藏窗口。 */
export const STEALTH_MARKER_TTL_MS = 5 * 60 * 1000;

/** 同一目标版本连续静默安装失败达到此次数后熔断，退回等用户手动安装。 */
export const MAX_STEALTH_FAILURES_PER_VERSION = 2;

export interface WindowBoundsSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StealthWindowSnapshot {
  visible: boolean;
  minimized: boolean;
  maximized: boolean;
  bounds: WindowBoundsSnapshot | null;
  /** macOS 上重启前是否有其他全屏应用（避免重启时切走用户当前全屏 Space）。 */
  otherAppFullScreen: boolean;
}

export interface StealthRelaunchMarker {
  schemaVersion: 1;
  ts: number;
  fromVersion: string;
  toVersion: string;
  /** `stealth` 表示无人值守静默恢复；`nav_only` 表示退出途中用户主动唤起了应用，重启后需回到前台。 */
  mode: "stealth" | "nav_only";
  window: StealthWindowSnapshot;
  /** 重启前主窗口 URL（仅接受 `ftai-app://app/` 同源地址）。 */
  pageUrl?: string;
}

export interface StealthUpdateState {
  schemaVersion: 1;
  pending: {
    fromVersion: string;
    toVersion: string;
    ts: number;
  } | null;
  failedVersions: Record<string, number>;
}

export type StealthOutcome =
  | { kind: "none" }
  | { kind: "succeeded"; fromVersion: string; toVersion: string }
  | { kind: "failed"; fromVersion: string; toVersion: string; failureCount: number; blocked: boolean };

/** 新进程启动时的窗口展示计划（严格区分 Windows 与 macOS 平台能力）。 */
export type StartupWindowPlan =
  | { kind: "normal" }
  | {
      kind: "foreground";
      bounds: WindowBoundsSnapshot | null;
      maximized: boolean;
      pageUrl?: string;
    }
  | {
      /** 静默常驻托盘：不调用 show()/showInactive()，用户点托盘时按保存的 bounds/maximized 瞬间弹出。 */
      kind: "hidden";
      bounds: WindowBoundsSnapshot | null;
      maximized: boolean;
      pageUrl?: string;
    }
  | {
      /** macOS 最小化恢复。 */
      kind: "minimized";
      bounds: WindowBoundsSnapshot | null;
      maximized: boolean;
      pageUrl?: string;
    }
  | {
      /** macOS 后台可见恢复：使用 setAlwaysOnTop(true, "normal", -1) + showInactive() 保持在其他窗口之后。 */
      kind: "background_behind";
      bounds: WindowBoundsSnapshot | null;
      maximized: boolean;
      pageUrl?: string;
    };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseBounds(raw: unknown): WindowBoundsSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    !isFiniteNumber(candidate.x) ||
    !isFiniteNumber(candidate.y) ||
    !isFiniteNumber(candidate.width) ||
    !isFiniteNumber(candidate.height)
  ) {
    return null;
  }
  if (candidate.width < 200 || candidate.height < 200) return null;
  return {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    width: Math.round(candidate.width),
    height: Math.round(candidate.height),
  };
}

/** 原子写 JSON：先写同目录临时文件再 rename，防止强杀或断电留下半截文件。 */
function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), "utf8");
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    // Windows 上目标文件偶发被杀软短暂占用时尝试先删再重命名，仍失败则清理临时文件
    try {
      unlinkSync(filePath);
      renameSync(tmpPath, filePath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // 忽略清理失败
      }
      throw error;
    }
  }
}

export function writeStealthMarker(userDataDir: string, marker: StealthRelaunchMarker): void {
  writeJsonAtomic(join(userDataDir, STEALTH_MARKER_FILE), marker);
}

/**
 * 读取并立即删除 `stealth-relaunch.json`（消费一次即焚）。
 * 文件不存在、损坏或超出 TTL 时一律返回 null，确保绝不因坏文件卡住正常启动。
 */
export function consumeStealthMarker(
  userDataDir: string,
  now: number = Date.now(),
): StealthRelaunchMarker | null {
  const filePath = join(userDataDir, STEALTH_MARKER_FILE);
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    unlinkSync(filePath);
  } catch {
    // 即便删不掉也继续解析，避免阻塞启动
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !isFiniteNumber(obj.ts)) return null;

  const age = now - obj.ts;
  if (age < 0 || age > STEALTH_MARKER_TTL_MS) return null;

  const mode = obj.mode === "nav_only" ? "nav_only" : obj.mode === "stealth" ? "stealth" : null;
  if (mode === null) return null;

  const winRaw = obj.window && typeof obj.window === "object" ? (obj.window as Record<string, unknown>) : {};
  const pageUrl =
    typeof obj.pageUrl === "string" && obj.pageUrl.startsWith("ftai-app://app/")
      ? obj.pageUrl
      : undefined;

  return {
    schemaVersion: 1,
    ts: obj.ts,
    fromVersion: typeof obj.fromVersion === "string" ? obj.fromVersion : "",
    toVersion: typeof obj.toVersion === "string" ? obj.toVersion : "",
    mode,
    window: {
      visible: winRaw.visible === true,
      minimized: winRaw.minimized === true,
      maximized: winRaw.maximized === true,
      bounds: parseBounds(winRaw.bounds),
      otherAppFullScreen: winRaw.otherAppFullScreen === true,
    },
    pageUrl,
  };
}

/**
 * 退出途中收到用户主动唤起事件（Dock / 托盘 / second-instance / 深链）：
 * 同步把已落盘的 marker 改为 `nav_only`，让即将拉起的新进程直接切到前台，避免用户误以为点击无效。
 */
export function promoteStealthMarkerToForeground(userDataDir: string): boolean {
  const filePath = join(userDataDir, STEALTH_MARKER_FILE);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<StealthRelaunchMarker>;
    if (!parsed || parsed.schemaVersion !== 1 || parsed.mode === "nav_only") return false;
    writeJsonAtomic(filePath, { ...parsed, mode: "nav_only" });
    return true;
  } catch {
    return false;
  }
}

export function readStealthUpdateState(userDataDir: string): StealthUpdateState {
  const filePath = join(userDataDir, STEALTH_STATE_FILE);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const failedRaw =
      parsed.failedVersions && typeof parsed.failedVersions === "object"
        ? (parsed.failedVersions as Record<string, unknown>)
        : {};
    const failedVersions: Record<string, number> = {};
    for (const [version, count] of Object.entries(failedRaw)) {
      if (isFiniteNumber(count) && count > 0) failedVersions[version] = Math.floor(count);
    }
    const pendingRaw =
      parsed.pending && typeof parsed.pending === "object"
        ? (parsed.pending as Record<string, unknown>)
        : null;
    const pending =
      pendingRaw &&
      typeof pendingRaw.fromVersion === "string" &&
      typeof pendingRaw.toVersion === "string" &&
      isFiniteNumber(pendingRaw.ts)
        ? {
            fromVersion: pendingRaw.fromVersion,
            toVersion: pendingRaw.toVersion,
            ts: pendingRaw.ts,
          }
        : null;
    return { schemaVersion: 1, pending, failedVersions };
  } catch {
    return { schemaVersion: 1, pending: null, failedVersions: {} };
  }
}

/** 触发静默安装前记录待验证的目标版本，供下次启动核对是否安装成功。 */
export function recordStealthAttempt(
  userDataDir: string,
  fromVersion: string,
  toVersion: string,
  now: number = Date.now(),
): void {
  const state = readStealthUpdateState(userDataDir);
  state.pending = { fromVersion, toVersion, ts: now };
  writeJsonAtomic(join(userDataDir, STEALTH_STATE_FILE), state);
}

/**
 * 新进程启动时核对上一次静默更新结果：
 * - 当前版本已变更为目标版本（或与 fromVersion 不同）→ 视为成功并清空 pending 与历史失败计数；
 * - 仍停留在 fromVersion → 目标版本失败次数 +1，达到上限后熔断该版本的静默重试。
 */
export function reconcileStealthOutcome(
  userDataDir: string,
  currentVersion: string,
): StealthOutcome {
  const state = readStealthUpdateState(userDataDir);
  const pending = state.pending;
  if (!pending) return { kind: "none" };

  state.pending = null;
  if (currentVersion !== pending.fromVersion) {
    delete state.failedVersions[pending.toVersion];
    writeJsonAtomic(join(userDataDir, STEALTH_STATE_FILE), state);
    return {
      kind: "succeeded",
      fromVersion: pending.fromVersion,
      toVersion: currentVersion,
    };
  }

  const nextCount = (state.failedVersions[pending.toVersion] ?? 0) + 1;
  state.failedVersions[pending.toVersion] = nextCount;
  writeJsonAtomic(join(userDataDir, STEALTH_STATE_FILE), state);
  return {
    kind: "failed",
    fromVersion: pending.fromVersion,
    toVersion: pending.toVersion,
    failureCount: nextCount,
    blocked: nextCount >= MAX_STEALTH_FAILURES_PER_VERSION,
  };
}

export function isStealthVersionBlocked(userDataDir: string, targetVersion: string): boolean {
  const state = readStealthUpdateState(userDataDir);
  return (state.failedVersions[targetVersion] ?? 0) >= MAX_STEALTH_FAILURES_PER_VERSION;
}

/**
 * 探测当前安装目录是否允许普通用户无提权直接覆盖写入：
 * - Windows：Node 的 `fs.accessSync(dir, W_OK)` 对 NTFS ACL 存在误判，必须真实尝试创建并删除探测文件；
 *   若用户安装到了 `C:\Program Files` 等受保护目录，此探测会返回 false，从而避免 NSIS `/S` 弹出 UAC 框。
 * - macOS：检查 `.app` 所在目录可写（排除直接从只读 DMG 挂载卷运行）。
 * - 其他平台（Linux）：暂不支持自动更新安装器，返回 false。
 */
export function canSilentInstallWithoutElevation(
  exePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32" && platform !== "darwin") return false;
  const targetDir =
    platform === "darwin"
      ? // `<parent>/FtAi Desktop.app/Contents/MacOS/FtAi Desktop` → 检查 `.app` 父目录或 `.app/Contents`
        resolve(dirname(exePath), "..", "..", "..")
      : dirname(exePath);

  const probeName = `.ftai-write-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const probePath = join(targetDir, probeName);
  try {
    const fd = openSync(probePath, "wx");
    closeSync(fd);
    unlinkSync(probePath);
    return true;
  } catch {
    try {
      unlinkSync(probePath);
    } catch {
      // 忽略
    }
    return false;
  }
}

/**
 * 将 `StealthRelaunchMarker` 映射为各平台的窗口恢复计划：
 * - `nav_only`（退出途中用户主动唤起）：恢复坐标与页面并切回前台（`foreground`）。
 * - `stealth`（无人值守静默重启）：Windows 与 macOS 统一静默留在托盘/Dock（`hidden`）：
 *   - Windows 下彻底规避无边框 Mica 窗口 `showInactive` 上浮抢焦点或任务栏闪烁；
 *   - macOS 下规避 Squirrel.Mac (`ShipIt`) 经 LaunchServices 默认激活进程导致的菜单栏抢占、焦点窃取与全屏 Space 切换
 *     （配合主进程启动早期 `setActivationPolicy("accessory")` + `app.hide()` 彻底退让前台）；
 *   - 用户点击托盘/Dock 唤起时，按保存的 `bounds` / `maximized` 瞬间弹出已就绪的窗口。
 */
export function resolveStartupWindowPlan(
  marker: StealthRelaunchMarker | null,
  _platform: NodeJS.Platform = process.platform,
): StartupWindowPlan {
  if (!marker) return { kind: "normal" };
  const base = {
    bounds: marker.window.bounds,
    maximized: marker.window.maximized,
    pageUrl: marker.pageUrl,
  };
  if (marker.mode === "nav_only") {
    return { kind: "foreground", ...base };
  }
  return { kind: "hidden", ...base };
}
