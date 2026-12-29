/** 主进程与引擎之间那条通道上的帧：形状与 Rust 侧 crates/host/src/broker.rs 的用例对照。 */
import { describe, expect, it } from "vitest";
import { parseEngineFrame } from "../apps/electron/main/host/engine-process";

const event = (name: string, params?: unknown) => {
  const frame = parseEngineFrame(JSON.stringify({ event: name, params }));
  return frame?.kind === "event" ? frame.event : undefined;
};

describe("引擎发来的帧", () => {
  it("打招呼时带约定的版本与应用版本", () => {
    expect(event("hello", { shellApiVersion: 1, engineProtocolVersion: 1, dataSchemaVersion: 1, appVersion: "1.2.3", safeMode: false }))
      .toEqual({ event: "hello", shellApiVersion: 1, appVersion: "1.2.3" });
    expect(event("hello", { appVersion: "1.2.3" })).toBeUndefined();
  });

  it("就绪时把页面的票据并进地址", () => {
    const ready = event("ready", { url: "ws://127.0.0.1:4321/ws?token=abc", ticket: "t", disabled: [{ zhCN: "记忆", enUS: "Memory" }, { zhCN: "只有一种语言" }] });
    expect(ready).toEqual({ event: "ready", endpoint: "ws://127.0.0.1:4321/ws?token=abc&desktopTicket=t", disabled: [{ zhCN: "记忆", enUS: "Memory" }] });
    expect(event("ready", { url: "ws://127.0.0.1:4321/ws?token=abc" })).toBeUndefined();
    expect(event("ready", { url: "not a url", ticket: "t" })).toBeUndefined();
  });

  it("没有版本的旧服务照样认得", () => {
    expect(event("waiting", { pid: 7, version: null })).toEqual({ event: "waiting", pid: 7, version: null });
    // 占着的一方已经撤了登记，说不出是谁
    expect(event("waiting", { pid: null, version: null })).toEqual({ event: "waiting", pid: null, version: null });
    expect(event("occupied", { pid: 7, executable: "/opt/ftai/ftai-rust-host", version: "0.16.10" }))
      .toEqual({ event: "occupied", pid: 7, executable: "/opt/ftai/ftai-rust-host", version: "0.16.10" });
  });

  it("不带参数的通知可以省略 params", () => {
    expect(event("started")).toEqual({ event: "started" });
    expect(event("stopRequested")).toEqual({ event: "stopRequested", restart: false });
    expect(event("stopRequested", { restart: true })).toEqual({ event: "stopRequested", restart: true });
  });

  it("带 id 的是请求", () => {
    expect(parseEngineFrame(JSON.stringify({ id: 3, method: "legacy.userToken", params: null })))
      .toEqual({ kind: "request", id: 3, method: "legacy.userToken", params: null });
    expect(parseEngineFrame(JSON.stringify({ id: 3 }))).toBeUndefined();
  });

  it("读不懂的一律不认", () => {
    expect(parseEngineFrame("not json")).toBeUndefined();
    expect(parseEngineFrame("[]")).toBeUndefined();
    expect(event("unknown")).toBeUndefined();
  });
});
