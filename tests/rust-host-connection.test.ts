import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { spawnBlockedFailurePageUrl } from "../apps/electron/main/host/failure-page";
import {
  formatHostExitCode,
  RustHostConnection,
  WINDOWS_EXIT_DLL_INIT_FAILED,
  WINDOWS_EXIT_LOGOFF,
  type HostFailure,
} from "../apps/electron/main/host/rust-host-connection";
import { APP_URL } from "../apps/electron/main/host/web-app";

describe("RustHostConnection spawn 同步异常处理（MAIN-3G / MAIN-3S）", () => {
  it("spawn 同步抛出 Error: spawn UNKNOWN 时不向外抛错、释放 current 并携带非 PII 诊断信息", () => {
    const failures: HostFailure[] = [];
    const spawnProcess = vi.fn(() => {
      throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", errno: -4094 });
    });

    const conn = new RustHostConnection({
      binary: "/nonexistent/ftai-rust-host.exe",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: (failure) => failures.push(failure),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: spawnProcess as unknown as typeof import("node:child_process").spawn,
    });

    expect(() => conn.connect({})).not.toThrow();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      message: "spawn UNKNOWN",
      kind: "spawn",
      code: "UNKNOWN",
      tags: { host_failure_kind: "spawn", host_error_code: "UNKNOWN" },
    });
    expect(failures[0]!.diagnostic).toContain("binary=ftai-rust-host.exe");
    expect(failures[0]!.diagnostic).toContain("error_code=UNKNOWN");
    expect(failures[0]!.diagnostic).toContain("binary_exists=false");

    // current 已正确释放，后续重试调用 connect 不会被卡死拦截
    expect(() => conn.connect({})).not.toThrow();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(failures).toHaveLength(2);
  });

  it("launcher 异步触发 error 事件时同样归类为 spawn 失败并携带诊断信息", () => {
    const failures: HostFailure[] = [];
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: null,
      stderr: null,
      unref: vi.fn(),
      kill: vi.fn(),
    }) as unknown as ChildProcess;
    const spawnProcess = vi.fn(() => fakeChild);

    const conn = new RustHostConnection({
      binary: "/nonexistent/ftai-rust-host.exe",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: (failure) => failures.push(failure),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: spawnProcess as unknown as typeof import("node:child_process").spawn,
    });

    conn.connect({});
    fakeChild.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES", errno: -13 }));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      message: "spawn EACCES",
      kind: "spawn",
      code: "EACCES",
      tags: { host_failure_kind: "spawn", host_error_code: "EACCES" },
    });
  });

  it("stopHost 在 spawn 同步抛出异常时正常 resolve 不产生未处理拒绝", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spawnProcess = vi.fn(() => {
      throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" });
    });

    const conn = new RustHostConnection({
      binary: "/nonexistent/ftai-rust-host.exe",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: vi.fn(),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: spawnProcess as unknown as typeof import("node:child_process").spawn,
    });

    await expect(conn.stopHost({})).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("spawnBlockedFailurePageUrl 渲染安全拦截引导与手动重试链接", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const page = decodeURIComponent(spawnBlockedFailurePageUrl(locale, "spawn UNKNOWN", "binary=ftai-rust-host.exe"));
      expect(page).toContain(`href="${APP_URL}"`);
      expect(page).toContain("spawn UNKNOWN");
      expect(page).toContain("min-height:100vh;-webkit-app-region:drag");
      expect(page).toContain("p,details{-webkit-app-region:no-drag}");
    }
  });
});

class FakeWebSocket extends EventTarget {
  readonly sent: string[] = [];
  readyState = 0;
  close = vi.fn(() => { this.readyState = 3; });
  send = vi.fn((data: string) => { this.sent.push(data); });

  emitOpen(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  emitError(message: string): void {
    this.dispatchEvent(Object.assign(new Event("error"), { error: new Error(message) }));
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

function fakeLauncher() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    unref: vi.fn(),
    kill: vi.fn(),
  }) as unknown as ChildProcess;
  return { child, stdout, stderr };
}

describe("RustHostConnection 生命周期通道与退出码分类（MAIN-38 / MAIN-37 / MAIN-29）", () => {
  it("formatHostExitCode 将 Windows NTSTATUS 格式化为大写十六进制", () => {
    expect(formatHostExitCode(WINDOWS_EXIT_DLL_INIT_FAILED)).toBe("0xC0000142");
    expect(formatHostExitCode(WINDOWS_EXIT_LOGOFF)).toBe("0x40010004");
    expect(formatHostExitCode(3221225477)).toBe("0xC0000005");
    expect(formatHostExitCode(1)).toBe("1");
    expect(formatHostExitCode(null)).toBe("null");
  });

  it("宿主发 WS Close 1001（计划内退出原因）时标记为非 fatal", async () => {
    const failures: HostFailure[] = [];
    const { child, stdout } = fakeLauncher();
    const ws = new FakeWebSocket();
    const conn = new RustHostConnection({
      binary: "/bin/ftai-rust-host",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: (failure) => failures.push(failure),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: vi.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      createWebSocket: () => ws as unknown as WebSocket,
      isPidAlive: () => false,
    });

    conn.connect({});
    stdout.write(`${JSON.stringify({ type: "ready", url: "ws://127.0.0.1:4321/ws?token=t", pid: 4242 })}\n`);
    await vi.waitFor(() => expect(ws.readyState).toBe(0));
    ws.emitOpen();
    ws.emitClose(1001, "the host executable was replaced");

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      kind: "lifecycle",
      code: 1001,
      fatal: false,
      transient: true,
      tags: {
        host_failure_kind: "lifecycle",
        host_ws_code: "1001",
        host_close_reason: "the host executable was replaced",
      },
    });
  });

  it("WS 1006 但宿主 PID 仍存活时视为瞬态回环断连（non-fatal + transient）", async () => {
    const failures: HostFailure[] = [];
    const { child, stdout } = fakeLauncher();
    const ws = new FakeWebSocket();
    const conn = new RustHostConnection({
      binary: "/bin/ftai-rust-host",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: (failure) => failures.push(failure),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: vi.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      createWebSocket: () => ws as unknown as WebSocket,
      isPidAlive: () => true,
    });

    conn.connect({});
    stdout.write(`${JSON.stringify({ type: "ready", url: "ws://127.0.0.1:4321/ws?token=t", pid: 4242 })}\n`);
    await vi.waitFor(() => expect(ws.readyState).toBe(0));
    ws.emitOpen();
    ws.emitError("ECONNRESET");
    ws.emitClose(1006, "");

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      kind: "lifecycle",
      code: 1006,
      fatal: false,
      transient: true,
      tags: { host_ws_code: "1006", host_ws_was_open: "true", host_pid_alive: "true" },
    });
    expect(failures[0]!.diagnostic).toContain("pid_alive=true");
    expect(failures[0]!.diagnostic).toContain("error=ECONNRESET");
  });

  it("WS 1006 且宿主 PID 已消失时标记为 fatal 并带上诊断上下文", async () => {
    const failures: HostFailure[] = [];
    const { child, stdout } = fakeLauncher();
    const ws = new FakeWebSocket();
    const conn = new RustHostConnection({
      binary: "/bin/ftai-rust-host",
      onOccupied: vi.fn(),
      onReady: vi.fn(),
      onFailure: (failure) => failures.push(failure),
      onStderr: vi.fn(),
      readLegacyUserToken: async () => null,
      spawnProcess: vi.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      createWebSocket: () => ws as unknown as WebSocket,
      isPidAlive: () => false,
    });

    conn.connect({});
    stdout.write(`${JSON.stringify({ type: "ready", url: "ws://127.0.0.1:4321/ws?token=t", pid: 4242 })}\n`);
    await vi.waitFor(() => expect(ws.readyState).toBe(0));
    ws.emitOpen();
    ws.emitClose(1006, "");

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      kind: "lifecycle",
      code: 1006,
      fatal: true,
      transient: false,
      tags: { host_ws_code: "1006", host_ws_was_open: "true", host_pid_alive: "false" },
    });
  });

  it("launcher 就绪前以 0x40010004 退出时标记 non-fatal；0xC0000005 标记 fatal 并附十六进制退出码标签", async () => {
    const runCase = async (code: number) => {
      const failures: HostFailure[] = [];
      const { child, stdout } = fakeLauncher();
      const conn = new RustHostConnection({
        binary: "/bin/ftai-rust-host",
        onOccupied: vi.fn(),
        onReady: vi.fn(),
        onFailure: (failure) => failures.push(failure),
        onStderr: vi.fn(),
        readLegacyUserToken: async () => null,
        spawnProcess: vi.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      });
      conn.connect({});
      stdout.end();
      child.emit("exit", code, null);
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      return failures[0]!;
    };

    const logoff = await runCase(WINDOWS_EXIT_LOGOFF);
    expect(logoff).toMatchObject({
      kind: "exit",
      code: WINDOWS_EXIT_LOGOFF,
      fatal: false,
      tags: { host_failure_kind: "exit", host_exit_code: "0x40010004" },
    });

    const av = await runCase(0xC0000005);
    expect(av).toMatchObject({
      kind: "exit",
      code: 0xC0000005,
      fatal: true,
      tags: { host_failure_kind: "exit", host_exit_code: "0xC0000005" },
    });
  });
});
