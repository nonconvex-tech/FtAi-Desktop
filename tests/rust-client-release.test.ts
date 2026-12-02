import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAbortError } from "../packages/client/app/src/client/lib/async-control";

/**
 * 这一代客户端的释放（services/rust/rust-client.ts 的 releaseRustClient）：用假 WebSocket 与 `vi.resetModules()` 模拟加载器
 * 每次换代重新求值应用这一行，核对释放后进行中的调用以 AbortError 结束、常驻订阅不再重订。
 */
const ipc = vi.hoisted(() => ({ call: vi.fn<() => Promise<string>>() }));

vi.mock("../packages/client/app/src/client/lib/ipc", () => ({ call: ipc.call }));

type Client = typeof import("../packages/client/app/src/client/services/rust/rust-client");
type Sent = { id?: number; method?: string; params?: unknown; cancel?: number };

const sockets: FakeSocket[] = [];

/** 假 WebSocket：页面一侧同浏览器（关闭是异步的，还在连接时先派发 error），宿主一侧由用例驱动。 */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeSocket.CONNECTING;
  readonly sent: Sent[] = [];

  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }

  send(data: string): void {
    if (this.readyState === FakeSocket.CONNECTING) throw new DOMException("still connecting", "InvalidStateError");
    if (this.readyState === FakeSocket.OPEN) this.sent.push(JSON.parse(data) as Sent);
  }

  close(): void {
    if (this.readyState < FakeSocket.CLOSING) this.readyState = FakeSocket.CLOSING;
  }
}

/** 跑完已排队的微任务与 IO 回调（假定时器只换 setTimeout，setImmediate 照常）。 */
async function flush(): Promise<void> {
  await setImmediate();
}

/** 新的一代：重新求值模块，同加载器重新物化应用这一行。 */
async function load(): Promise<Client> {
  vi.resetModules();
  return await import("../packages/client/app/src/client/services/rust/rust-client");
}

beforeEach(() => {
  sockets.length = 0;
  ipc.call.mockReset();
  ipc.call.mockResolvedValue("ws://127.0.0.1:1/?token=t");
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("这一代 Rust 客户端的释放", () => {
  it("还在取地址时释放：地址回来后不建连接，调用以 AbortError 结束", async () => {
    let answer: (url: string) => void = () => {};
    ipc.call.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const client = await load();
    const watched = vi.fn();
    client.rustWatch("catalog.watch", null, watched);
    const reply = client.rustRequest("models.catalog").catch((error: unknown) => error);
    client.releaseRustClient();
    answer("ws://127.0.0.1:1/?token=t");
    const error = await reply;
    expect(isAbortError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(client.RustHostError);
    await flush();
    expect(sockets).toHaveLength(0);
    expect(ipc.call).toHaveBeenCalledTimes(1);
    expect(watched).not.toHaveBeenCalled();
  });

  it("释放可以重复调用；之后的调用直接以 AbortError 拒绝，不再连接", async () => {
    const client = await load();
    client.releaseRustClient();
    client.releaseRustClient();
    const refused = await client.rustRequest("models.catalog").catch((error: unknown) => error);
    expect(isAbortError(refused)).toBe(true);
    expect(isAbortError(await client.rustStream("catalog.watch", null, vi.fn()).catch((error: unknown) => error))).toBe(true);
    const watched = vi.fn();
    client.rustWatch("catalog.watch", null, watched)();
    await flush();
    expect(ipc.call).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expect(watched).not.toHaveBeenCalled();
  });
});
