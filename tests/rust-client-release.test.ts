import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAbortError } from "../packages/client/app/src/client/lib/async-control";

/**
 * 这一代客户端的释放（services/rust/rust-client.ts 的 releaseRustClient）：用假 WebSocket 与 `vi.resetModules()` 模拟加载器
 * 每次换代重新求值应用这一行，核对释放后本代的连接全部关闭、进行中的调用以 AbortError 结束、常驻订阅不再重订，
 * 以及旧一代迟到的 open、应答与推送碰不到新一代。remote 桥遇到 AbortError 不重开，见 rust-plugin-remote.test.ts 里
 * 「连接断开以外的失败原样抛出、不再重开」。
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

  /** 页面要关：只进入 CLOSING，关闭事件等用例调 {@link closed} 才派发，好核对释放不等它。 */
  close(): void {
    if (this.readyState < FakeSocket.CLOSING) this.readyState = FakeSocket.CLOSING;
  }

  accept(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  push(frame: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  /** 关闭完成（宿主断开或页面关掉之后）：还没连上的先派发 error。 */
  closed(): void {
    const connecting = this.readyState === FakeSocket.CONNECTING;
    this.readyState = FakeSocket.CLOSED;
    if (connecting) this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new Event("close"));
  }

  /** 这条连接上第一个调用 `method` 的请求 id。 */
  idOf(method: string): number {
    const id = this.sent.find((frame) => frame.method === method)?.id;
    if (id === undefined) throw new Error(`${method} was not sent`);
    return id;
  }
}

/** 页面上还开着的连接（没关、也没被宿主断开）。 */
function active(): FakeSocket[] {
  return sockets.filter((socket) => socket.readyState < FakeSocket.CLOSING);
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

/** 等第 `count` 条连接建起来，接受它，再等这一代的调用发出 `frames` 帧。 */
async function connected(count: number, frames: number): Promise<FakeSocket> {
  for (let tries = 0; sockets.length < count && tries < 50; tries += 1) await flush();
  const socket = sockets[count - 1];
  if (socket === undefined) throw new Error(`socket ${count} was not opened`);
  socket.accept();
  for (let tries = 0; socket.sent.length < frames && tries < 50; tries += 1) await flush();
  expect(socket.sent).toHaveLength(frames);
  return socket;
}

beforeEach(() => {
  sockets.length = 0;
  ipc.call.mockReset();
  ipc.call.mockResolvedValue("ws://127.0.0.1:1/?token=t");
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("这一代 Rust 客户端的释放", () => {
  it("十轮换代之后只剩当前一代的连接", async () => {
    let previous: Client | undefined;
    for (let round = 1; round <= 10; round += 1) {
      // 加载器先撤销旧的一行，再物化新的
      previous?.releaseRustClient();
      const client = await load();
      const items: unknown[] = [];
      client.rustWatch("catalog.watch", null, (item) => { items.push(item); });
      const reply = client.rustRequest<string>("models.catalog");
      const socket = await connected(round, 2);
      socket.push({ id: socket.idOf("catalog.watch"), item: round });
      socket.push({ id: socket.idOf("models.catalog"), result: `catalog ${round}` });
      await expect(reply).resolves.toBe(`catalog ${round}`);
      expect(items).toEqual([round]);
      expect(active()).toEqual([socket]);
      previous = client;
    }
    await flush();
    // 旧的九代都没有重订、重连
    expect(sockets).toHaveLength(10);
    expect(ipc.call).toHaveBeenCalledTimes(10);
  });

  it("同一代多个订阅者共享一条流；最后一个离开后流保留，本代释放时结束、不再重订", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = await load();
    const { providerServiceRust } = await import("../packages/client/app/src/client/services/rust/provider.service.rust");
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = providerServiceRust.onCatalogChanged(first);
    const offSecond = providerServiceRust.onCatalogChanged(second);
    const socket = await connected(1, 1);
    const watch = socket.idOf("models.watch");
    socket.push({ id: watch, item: { routes: 1 } });
    expect(first).toHaveBeenCalledWith({ routes: 1 });
    expect(second).toHaveBeenCalledWith({ routes: 1 });

    offFirst();
    offSecond();
    socket.push({ id: watch, item: { routes: 2 } });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    // 没有订阅者了，流照旧跟随到这一代结束
    expect(socket.sent.filter((frame) => frame.cancel !== undefined)).toEqual([]);
    expect(active()).toEqual([socket]);

    client.releaseRustClient();
    expect(socket.readyState).toBe(FakeSocket.CLOSING);
    socket.closed();
    await flush();
    expect(sockets).toHaveLength(1);
    expect(ipc.call).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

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

  it("socket 还在连接时释放：立即关掉它，调用以 AbortError 结束，不等关闭事件", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = await load();
    client.rustWatch("catalog.watch", null, vi.fn());
    const reply = client.rustRequest("models.catalog").catch((error: unknown) => error);
    for (let tries = 0; sockets.length < 1 && tries < 50; tries += 1) await flush();
    const [socket] = sockets;
    expect(socket?.readyState).toBe(FakeSocket.CONNECTING);

    client.releaseRustClient();
    expect(socket?.readyState).toBe(FakeSocket.CLOSING);
    expect(isAbortError(await reply)).toBe(true);
    // 关闭事件晚到（还没连上，先 error 后 close）：不改变结果，也不重连
    socket?.closed();
    await flush();
    expect(socket?.sent).toEqual([]);
    expect(sockets).toHaveLength(1);
    expect(ipc.call).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("退避中撤销或释放：等待立即结束，不等定时器到点，也不建新连接", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = await load();
    const stop = client.rustWatch("catalog.watch", null, vi.fn());
    client.rustWatch("workspace.watch", null, vi.fn());
    const socket = await connected(1, 2);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // 宿主断开：两个订阅都进入退避
    socket.closed();
    await flush();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(2);

    stop();
    expect(vi.getTimerCount()).toBe(1);
    client.releaseRustClient();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    expect(sockets).toHaveLength(1);
    expect(ipc.call).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("旧一代迟到的 open、应答与推送晚于新一代建立，碰不到任何一代的回调", async () => {
    const old = await load();
    const oldItems = vi.fn();
    old.rustWatch("catalog.watch", null, oldItems);
    const oldReply = old.rustRequest("models.catalog").catch((error: unknown) => error);
    const oldSocket = await connected(1, 2);
    old.releaseRustClient();
    expect(isAbortError(await oldReply)).toBe(true);

    const next = await load();
    const nextItems = vi.fn();
    next.rustWatch("catalog.watch", null, nextItems);
    const nextSocket = await connected(2, 1);

    // 两代的请求 id 各自从 1 数起：旧连接上迟到的帧只能落在旧连接上
    oldSocket.dispatchEvent(new Event("open"));
    oldSocket.push({ id: oldSocket.idOf("catalog.watch"), item: "late" });
    oldSocket.push({ id: oldSocket.idOf("models.catalog"), result: "late" });
    oldSocket.closed();
    await flush();
    expect(oldItems).not.toHaveBeenCalled();
    expect(nextItems).not.toHaveBeenCalled();

    nextSocket.push({ id: nextSocket.idOf("catalog.watch"), item: "fresh" });
    expect(nextItems).toHaveBeenCalledWith("fresh");
    expect(nextSocket.sent).toEqual([{ id: 1, method: "catalog.watch", params: null }]);
    expect(active()).toEqual([nextSocket]);
    expect(sockets).toHaveLength(2);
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
