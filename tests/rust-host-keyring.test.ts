/**
 * Rust 宿主的钥匙串小助手（apps/rust-host/crates/host/keyring-helper.cjs）：三种操作的应答形状、失败装进应答而不抛错。
 * 原生模块换成内存替身；条目地址规则在 Rust 侧，这里只验证原样转交。另验证主进程对宿主消息与生命周期通道帧的解析。
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { legacyUserTokenRequestId, lifecycleUrl, parseRustHostEvent } from "../apps/electron/main/host/rust-host-connection";

interface Entry {
  getPassword(): Promise<string | null>;
  setPassword(value: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
}
type AsyncEntry = new (service: string, account: string) => Entry;
interface Request { id: number; op: string; service: string; account: string; value?: string }

const { answer } = createRequire(import.meta.url)("../apps/rust-host/crates/host/keyring-helper.cjs") as {
  answer: (request: Request, entry: AsyncEntry) => Promise<Record<string, unknown>>;
};

function memoryEntry(entries = new Map<string, string>()): AsyncEntry {
  return class {
    private readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}\n${account}`;
    }

    // 与真实实现一致：条目不存在时返回 null
    getPassword(): Promise<string | null> {
      return Promise.resolve(entries.get(this.key) ?? null);
    }

    setPassword(value: string): Promise<void> {
      entries.set(this.key, value);
      return Promise.resolve();
    }

    deleteCredential(): Promise<boolean> {
      return Promise.resolve(entries.delete(this.key));
    }
  };
}

function request(op: string, value?: string): Request {
  return { id: 7, op, service: "ftai-harness:0123456789abcdef", account: "ref:FTAI_USER_TOKEN", ...(value === undefined ? {} : { value }) };
}

describe("钥匙串小助手的应答", () => {
  it("取、写、删原样转交，应答带同一个 id", async () => {
    const entries = new Map<string, string>();
    const entry = memoryEntry(entries);
    expect(await answer(request("get"), entry)).toEqual({ id: 7, value: null });
    expect(await answer(request("set", "secret"), entry)).toEqual({ id: 7 });
    expect(entries.get("ftai-harness:0123456789abcdef\nref:FTAI_USER_TOKEN")).toBe("secret");
    expect(await answer(request("get"), entry)).toEqual({ id: 7, value: "secret" });
    expect(await answer(request("delete"), entry)).toEqual({ id: 7, deleted: true });
    expect(await answer(request("delete"), entry)).toEqual({ id: 7, deleted: false });
  });

  it("set 不带值、不认识的操作与钥匙串报错，原因都装进应答", async () => {
    const entry = memoryEntry();
    expect(await answer(request("set"), entry)).toEqual({ id: 7, error: "keyring set needs a value" });
    expect(await answer(request("list"), entry)).toEqual({ id: 7, error: "unknown keyring op: list" });
    const locked: AsyncEntry = class {
      getPassword(): Promise<string | null> { return Promise.reject(new Error("keychain is locked")); }
      setPassword(): Promise<void> { return Promise.resolve(); }
      deleteCredential(): Promise<boolean> { return Promise.resolve(false); }
    };
    expect(await answer(request("get"), locked)).toEqual({ id: 7, error: "keychain is locked" });
  });
});

describe("宿主发来的消息", () => {
  it("stdout 上只认 ready、occupied 与 fatal，字段齐全才算合法", () => {
    expect(parseRustHostEvent(JSON.stringify({ type: "ready", url: "ws://127.0.0.1:1/ws?token=t", pid: 42 }))).toEqual({ type: "ready", url: "ws://127.0.0.1:1/ws?token=t", pid: 42 });
    expect(parseRustHostEvent(JSON.stringify({ type: "ready", url: "ws://127.0.0.1:1/ws?token=t" }))).toBeUndefined();
    expect(parseRustHostEvent(JSON.stringify({ type: "fatal", message: "m", diagnostic: "d" }))).toEqual({ type: "fatal", message: "m", diagnostic: "d" });
    expect(parseRustHostEvent(JSON.stringify({ type: "ready" }))).toBeUndefined();
    // 另一份安装的宿主占着数据目录：带着是谁，版本可以没有
    expect(parseRustHostEvent(JSON.stringify({ type: "occupied", pid: 7, executable: "/opt/ftai/ftai-rust-host", version: "0.14.12" })))
      .toEqual({ type: "occupied", pid: 7, executable: "/opt/ftai/ftai-rust-host", version: "0.14.12" });
    expect(parseRustHostEvent(JSON.stringify({ type: "occupied", pid: 7, executable: "/opt/ftai/ftai-rust-host", version: null })))
      .toEqual({ type: "occupied", pid: 7, executable: "/opt/ftai/ftai-rust-host", version: null });
    expect(parseRustHostEvent(JSON.stringify({ type: "occupied", pid: 7 }))).toBeUndefined();
    expect(parseRustHostEvent(JSON.stringify({ type: "log", ts: 1, level: "info", name: "x", message: "y" }))).toBeUndefined();
    expect(parseRustHostEvent("not json")).toBeUndefined();
  });

  it("生命周期通道与宿主协议同端口、同令牌", () => {
    expect(lifecycleUrl("ws://127.0.0.1:4321/ws?token=abc")).toBe("ws://127.0.0.1:4321/lifecycle?token=abc");
  });

  it("取旧登录令牌的请求同 0.12 宿主，要带数字 id；给启动入口的消息不理", () => {
    expect(legacyUserTokenRequestId(JSON.stringify({ type: "legacy-user-token-request", id: 3 }))).toBe(3);
    expect(legacyUserTokenRequestId(JSON.stringify({ type: "legacy-user-token-request" }))).toBeUndefined();
    expect(legacyUserTokenRequestId(JSON.stringify({ type: "app-started", failed: [] }))).toBeUndefined();
  });
});
