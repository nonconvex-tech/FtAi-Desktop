import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canSilentInstallWithoutElevation,
  consumeStealthMarker,
  isStealthVersionBlocked,
  MAX_STEALTH_FAILURES_PER_VERSION,
  promoteStealthMarkerToForeground,
  reconcileStealthOutcome,
  recordStealthAttempt,
  resolveStartupWindowPlan,
  STEALTH_MARKER_TTL_MS,
  writeStealthMarker,
  type StealthRelaunchMarker,
} from "../apps/electron/main/updater/stealth-relaunch";
import {
  DEFAULT_STEALTH_IDLE_DELAY_MS,
  HOST_BUSY_RETRY_DELAY_MS,
  resolveStealthIdleDelayMs,
  StealthUpdateScheduler,
  type HostIdleResult,
  type StealthUpdateSchedulerOptions,
} from "../apps/electron/main/updater/stealth-scheduler";

function makeMarker(overrides: Partial<StealthRelaunchMarker> = {}): StealthRelaunchMarker {
  return {
    schemaVersion: 1,
    ts: 1_700_000_000_000,
    fromVersion: "0.15.10",
    toVersion: "0.15.11",
    mode: "stealth",
    window: {
      visible: true,
      minimized: false,
      maximized: false,
      bounds: { x: 100, y: 120, width: 1280, height: 800 },
      otherAppFullScreen: false,
    },
    pageUrl: "ftai-app://app/chat/abc",
    ...overrides,
  };
}

describe("stealth-relaunch marker 与熔断状态", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ftai-stealth-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("marker 写入后消费一次即焚，且过滤非同源 pageUrl", () => {
    const marker = makeMarker({ pageUrl: "https://evil.example/phish" });
    writeStealthMarker(dir, marker);

    const first = consumeStealthMarker(dir, marker.ts + 5_000);
    expect(first).not.toBeNull();
    expect(first?.mode).toBe("stealth");
    expect(first?.pageUrl).toBeUndefined();
    expect(first?.window.bounds).toEqual({ x: 100, y: 120, width: 1280, height: 800 });

    // 第二次读取必须为空（防止异常退出后重复生效）
    expect(consumeStealthMarker(dir, marker.ts + 6_000)).toBeNull();
  });

  test("超出 5 分钟 TTL 或时间戳倒流的 marker 自动丢弃", () => {
    const marker = makeMarker();
    writeStealthMarker(dir, marker);
    expect(consumeStealthMarker(dir, marker.ts + STEALTH_MARKER_TTL_MS + 1)).toBeNull();

    writeStealthMarker(dir, marker);
    expect(consumeStealthMarker(dir, marker.ts - 1)).toBeNull();
  });

  test("退出途中用户唤起会把 marker 改写为 nav_only", () => {
    const marker = makeMarker();
    writeStealthMarker(dir, marker);

    expect(promoteStealthMarkerToForeground(dir)).toBe(true);
    // 已是 nav_only 不重复改写
    expect(promoteStealthMarkerToForeground(dir)).toBe(false);

    const consumed = consumeStealthMarker(dir, marker.ts + 2_000);
    expect(consumed?.mode).toBe("nav_only");
    expect(consumed?.pageUrl).toBe("ftai-app://app/chat/abc");
  });

  test("同一目标版本连续静默安装未生效达到 2 次后熔断，升级成功后清零", () => {
    expect(isStealthVersionBlocked(dir, "0.15.11")).toBe(false);

    for (let i = 1; i <= MAX_STEALTH_FAILURES_PER_VERSION; i += 1) {
      recordStealthAttempt(dir, "0.15.10", "0.15.11", 1000 + i);
      const outcome = reconcileStealthOutcome(dir, "0.15.10");
      expect(outcome).toEqual({
        kind: "failed",
        fromVersion: "0.15.10",
        toVersion: "0.15.11",
        failureCount: i,
        blocked: i >= MAX_STEALTH_FAILURES_PER_VERSION,
      });
    }
    expect(isStealthVersionBlocked(dir, "0.15.11")).toBe(true);
    // 其他新版本不受旧版本熔断影响
    expect(isStealthVersionBlocked(dir, "0.15.12")).toBe(false);

    // 模拟用户手动升到 0.15.11 或新版本后清零
    recordStealthAttempt(dir, "0.15.10", "0.15.11", 2000);
    expect(reconcileStealthOutcome(dir, "0.15.11")).toEqual({
      kind: "succeeded",
      fromVersion: "0.15.10",
      toVersion: "0.15.11",
    });
    expect(isStealthVersionBlocked(dir, "0.15.11")).toBe(false);
  });

  test("Windows 选 A 策略：所有 stealth 重启统一留在托盘（hidden），仅 nav_only 切前台", () => {
    const visibleBackground = makeMarker({
      mode: "stealth",
      window: { visible: true, minimized: false, maximized: true, bounds: { x: 10, y: 20, width: 1200, height: 800 }, otherAppFullScreen: false },
    });
    expect(resolveStartupWindowPlan(visibleBackground, "win32")).toEqual({
      kind: "hidden",
      bounds: { x: 10, y: 20, width: 1200, height: 800 },
      maximized: true,
      pageUrl: "ftai-app://app/chat/abc",
    });

    const minimized = makeMarker({
      mode: "stealth",
      window: { visible: true, minimized: true, maximized: false, bounds: null, otherAppFullScreen: false },
    });
    expect(resolveStartupWindowPlan(minimized, "win32").kind).toBe("hidden");

    const woken = makeMarker({ mode: "nav_only" });
    expect(resolveStartupWindowPlan(woken, "win32").kind).toBe("foreground");
    expect(resolveStartupWindowPlan(null, "win32")).toEqual({ kind: "normal" });
  });

  test("macOS 策略：stealth 统一走 hidden（规避 ShipIt LaunchServices 抢占菜单栏与焦点），nav_only 切前台", () => {
    expect(
      resolveStartupWindowPlan(
        makeMarker({ window: { visible: false, minimized: false, maximized: false, bounds: null, otherAppFullScreen: false } }),
        "darwin",
      ).kind,
    ).toBe("hidden");

    expect(
      resolveStartupWindowPlan(
        makeMarker({ window: { visible: true, minimized: false, maximized: true, bounds: { x: 10, y: 20, width: 1200, height: 800 }, otherAppFullScreen: false } }),
        "darwin",
      ),
    ).toEqual({
      kind: "hidden",
      bounds: { x: 10, y: 20, width: 1200, height: 800 },
      maximized: true,
      pageUrl: "ftai-app://app/chat/abc",
    });

    expect(resolveStartupWindowPlan(makeMarker({ mode: "nav_only" }), "darwin").kind).toBe("foreground");
  });

  test("安装目录写权限探测：可写目录放行，只读目录与 Linux 拦截", () => {
    const fakeExe = join(dir, "FtAi Desktop.exe");
    expect(canSilentInstallWithoutElevation(fakeExe, "win32")).toBe(true);
    expect(canSilentInstallWithoutElevation(fakeExe, "linux")).toBe(false);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      chmodSync(dir, 0o555);
      try {
        expect(canSilentInstallWithoutElevation(fakeExe, "win32")).toBe(false);
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  });
});

describe("StealthUpdateScheduler 空闲调度状态机", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createHarness(overrides: Partial<StealthUpdateSchedulerOptions> = {}) {
    const state = {
      enabled: true,
      downloadedVersion: "0.15.11" as string | null,
      action: "optional" as "none" | "optional" | "forced",
      blocked: false,
      canInstallSilently: true,
      focused: false,
      fullScreen: false,
      hostIdle: {
        idle: true,
        activeSessions: 0,
        activeTerminals: 0,
        pendingInteractions: 0,
        remoteControlConnected: false,
      } as HostIdleResult,
    };
    const performStealthInstall = vi.fn(async () => undefined);
    const checkHostIdle = vi.fn(async () => state.hostIdle);
    const scheduler = new StealthUpdateScheduler({
      isEnabled: () => state.enabled,
      getDownloadedVersion: () => state.downloadedVersion,
      getUpdateAction: () => state.action,
      isVersionBlocked: () => state.blocked,
      canInstallSilently: () => state.canInstallSilently,
      isAnyWindowFocused: () => state.focused,
      isAnyWindowFullScreen: () => state.fullScreen,
      checkHostIdle,
      performStealthInstall,
      ...overrides,
    });
    return { state, scheduler, performStealthInstall, checkHostIdle };
  }

  test("全部空闲满 10 分钟后二次终检通过并触发静默安装", async () => {
    const { scheduler, performStealthInstall, checkHostIdle } = createHarness();
    scheduler.reportUpdaterStateChange();
    expect(scheduler.isCountdownActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS - 1);
    expect(performStealthInstall).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(checkHostIdle).toHaveBeenCalledTimes(1);
    expect(performStealthInstall).toHaveBeenCalledWith("0.15.11");
  });

  test("倒计时期间窗口重新获焦立刻取消，失焦后重新计时 10 分钟", async () => {
    const { state, scheduler, performStealthInstall } = createHarness();
    scheduler.reportUpdaterStateChange();

    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS - 5_000);
    state.focused = true;
    scheduler.reportWindowFocus();
    expect(scheduler.isCountdownActive()).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(performStealthInstall).not.toHaveBeenCalled();

    state.focused = false;
    scheduler.reportWindowBlur();
    expect(scheduler.isCountdownActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS);
    expect(performStealthInstall).toHaveBeenCalledTimes(1);
  });

  test("有没保存的文件改动时不重启：倒计时中出现立刻取消，保存后重新等满 10 分钟", async () => {
    const { state, scheduler, performStealthInstall } = createHarness();
    scheduler.reportUpdaterStateChange();

    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS - 5_000);
    scheduler.setUnsavedFiles(true);
    expect(scheduler.isCountdownActive()).toBe(false);
    expect(scheduler.idleBlocker()).toBe("unsaved_files");

    // 锁屏离开或失焦都不能绕过
    scheduler.reportScreenLock();
    scheduler.reportWindowBlur();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS * 2);
    expect(performStealthInstall).not.toHaveBeenCalled();

    // 用户正看着窗口时保存：等失焦后才开始计时
    state.focused = true;
    scheduler.reportScreenUnlock();
    scheduler.setUnsavedFiles(false);
    expect(scheduler.isCountdownActive()).toBe(false);
    state.focused = false;
    scheduler.reportWindowBlur();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS - 1);
    expect(performStealthInstall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(performStealthInstall).toHaveBeenCalledTimes(1);
  });

  test("查询宿主期间出现没保存的文件改动：取消触发，保存后恢复", async () => {
    let answer: (result: HostIdleResult) => void = () => undefined;
    const checkHostIdle = vi.fn(() => new Promise<HostIdleResult>((resolve) => { answer = resolve; }));
    const { state, scheduler, performStealthInstall } = createHarness({ checkHostIdle });
    scheduler.reportUpdaterStateChange();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS);
    scheduler.setUnsavedFiles(true);
    answer(state.hostIdle);
    await vi.advanceTimersByTimeAsync(0);
    expect(performStealthInstall).not.toHaveBeenCalled();
    scheduler.setUnsavedFiles(false);
    expect(scheduler.isCountdownActive()).toBe(true);
  });

  test("本地门禁拦截：forced / 关闭自动下载 / 需 UAC 提权 / 全屏 / 熔断 / 休眠", async () => {
    const { state, scheduler } = createHarness();

    state.action = "forced";
    expect(scheduler.idleBlocker()).toBe("forced_interactive");
    state.action = "optional";

    scheduler.setAutoUpdateEnabled(false);
    expect(scheduler.idleBlocker()).toBe("auto_update_off");
    scheduler.setAutoUpdateEnabled(true);

    state.canInstallSilently = false;
    expect(scheduler.idleBlocker()).toBe("elevation_required");
    state.canInstallSilently = true;

    state.fullScreen = true;
    expect(scheduler.idleBlocker()).toBe("window_fullscreen");
    state.fullScreen = false;

    state.blocked = true;
    expect(scheduler.idleBlocker()).toBe("install_keeps_failing");
    state.blocked = false;

    scheduler.reportSystemSuspend();
    expect(scheduler.idleBlocker()).toBe("system_suspended");
    scheduler.reportSystemResume();
    expect(scheduler.idleBlocker()).toBeNull();
  });

  test("锁屏态放行静默更新倒计时，解锁且窗口仍聚焦时立即取消", async () => {
    const { state, scheduler, performStealthInstall } = createHarness();
    state.focused = true;
    scheduler.reportUpdaterStateChange();
    expect(scheduler.idleBlocker()).toBe("window_focused");
    expect(scheduler.isCountdownActive()).toBe(false);

    // 用户锁屏离开电脑：即便 BrowserWindow.getFocusedWindow() 仍返回锁屏前窗口，也启动倒计时
    scheduler.reportScreenLock();
    expect(scheduler.idleBlocker()).toBeNull();
    expect(scheduler.isCountdownActive()).toBe(true);

    // 倒计时未满时用户解锁回到电脑：立刻取消倒计时
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS - 5_000);
    scheduler.reportScreenUnlock();
    expect(scheduler.idleBlocker()).toBe("window_focused");
    expect(scheduler.isCountdownActive()).toBe(false);

    // 再次锁屏并撑满 10 分钟：成功触发静默安装
    scheduler.reportScreenLock();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS);
    expect(performStealthInstall).toHaveBeenCalledWith("0.15.11");
  });

  test("倒计时到期但 Rust 宿主在忙（活跃轮次或终端）则延后 5 分钟复检，空闲后触发", async () => {
    const { state, scheduler, performStealthInstall, checkHostIdle } = createHarness();
    state.hostIdle = {
      idle: false,
      activeSessions: 1,
      activeTerminals: 1,
      pendingInteractions: 0,
      remoteControlConnected: false,
    };

    scheduler.reportUpdaterStateChange();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS);
    expect(checkHostIdle).toHaveBeenCalledTimes(1);
    expect(performStealthInstall).not.toHaveBeenCalled();
    expect(scheduler.isCountdownActive()).toBe(true);

    // 5 分钟后宿主变空闲，再次复检成功触发
    state.hostIdle = {
      idle: true,
      activeSessions: 0,
      activeTerminals: 0,
      pendingInteractions: 0,
      remoteControlConnected: false,
    };
    await vi.advanceTimersByTimeAsync(HOST_BUSY_RETRY_DELAY_MS);
    expect(checkHostIdle).toHaveBeenCalledTimes(2);
    expect(performStealthInstall).toHaveBeenCalledWith("0.15.11");
  });

  test("异步查询宿主期间用户突然聚焦窗口，返回后取消触发", async () => {
    let resolveProbe!: (value: HostIdleResult) => void;
    const { state, scheduler, performStealthInstall } = createHarness({
      checkHostIdle: () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    });

    scheduler.reportUpdaterStateChange();
    await vi.advanceTimersByTimeAsync(DEFAULT_STEALTH_IDLE_DELAY_MS);

    // 模拟查询期间用户点开了窗口
    state.focused = true;
    resolveProbe({
      idle: true,
      activeSessions: 0,
      activeTerminals: 0,
      pendingInteractions: 0,
      remoteControlConnected: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(performStealthInstall).not.toHaveBeenCalled();
  });

  test("FTAI_STEALTH_UPDATE_DELAY_MS 解析与下限保护", () => {
    expect(resolveStealthIdleDelayMs({})).toBe(DEFAULT_STEALTH_IDLE_DELAY_MS);
    expect(resolveStealthIdleDelayMs({ FTAI_STEALTH_UPDATE_DELAY_MS: "500" })).toBe(
      DEFAULT_STEALTH_IDLE_DELAY_MS,
    );
    expect(resolveStealthIdleDelayMs({ FTAI_STEALTH_UPDATE_DELAY_MS: "15000" })).toBe(15_000);
  });
});
