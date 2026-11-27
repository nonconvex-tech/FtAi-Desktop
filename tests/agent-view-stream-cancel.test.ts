import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 一张卡片只开一条取流，退场时全部释放。这里锁服务层（`services/rust/rust-client.ts`）的一环：
 * 流式调用一发起就被取消（同一个同步块里：画中画的卡片挂上后，组件同步重量一次、又把它撤掉），宿主上不能留下这路订阅。
 *
 * `invoke` 先 `await connection()` 才登记取消的监听；取消正好发生在这一跳里时，监听挂在一个已经中止的信号上永远不触发，
 * 请求照样发出、再也不会发 `cancel`。电脑操控的 `ftaiComputerUse.frames` 于是在宿主与小程序那边一直取流（实机：小程序
 * 日志两行「开始取流」、只有一行「已释放」）。
 *
 * 假 WebSocket 与模块重载的做法同 `rust-client-release.test.ts`。
 */
const ipc = vi.hoisted(() => ({ call: vi.fn<() => Promise<string>>() }));

vi.mock("../packages/client/app/src/client/lib/ipc", () => ({ call: ipc.call }));

type Client = typeof import("../packages/client/app/src/client/services/rust/rust-client");
type Sent = { id?: number; method?: string; params?: unknown; cancel?: number };

const sockets: FakeSocket[] = [];

/** 假 WebSocket：页面一侧同浏览器，宿主一侧由用例驱动。 */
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

  accept(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  push(frame: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await setImmediate();
}

async function load(): Promise<Client> {
  vi.resetModules();
  return await import("../packages/client/app/src/client/services/rust/rust-client");
}

/** 这条连接上还挂在宿主那边的订阅：发出了请求、没发 `cancel`、宿主也没结束它的调用。 */
function live(socket: FakeSocket, method: string, ended: ReadonlySet<number> = new Set()): number[] {
  const cancelled = new Set(socket.sent.flatMap((frame) => (frame.cancel === undefined ? [] : [frame.cancel])));
  return socket.sent
    .filter((frame) => frame.method === method && frame.id !== undefined)
    .map((frame) => frame.id!)
    .filter((id) => !cancelled.has(id) && !ended.has(id));
}

const FRAMES = "ftaiComputerUse.frames";
const PARAMS = { sessionId: "s", windowId: 11, maxEdge: 800, fps: 30 };

beforeEach(() => {
  sockets.length = 0;
  ipc.call.mockReset();
  ipc.call.mockResolvedValue("ws://127.0.0.1:1/?token=t");
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("流式调用一发起就被取消", () => {
  it("连接已经建好：取消发生在等连接的那一跳里，宿主上不留下这路订阅", async () => {
    const client = await load();
    // 先用一次调用把连接建好（画中画取流时连接早已在用）。
    const warm = client.rustRequest<string>("hello");
    for (let tries = 0; sockets.length < 1 && tries < 50; tries += 1) await flush();
    const socket = sockets[0]!;
    socket.accept();
    await flush();
    socket.push({ id: socket.sent[0]!.id, result: "ok" });
    await warm;

    // 发起帧推送，紧接着（同一个同步块里）取消。
    const controller = new AbortController();
    const items: unknown[] = [];
    const settled = client.rustStream(FRAMES, PARAMS, (item) => { items.push(item); }, controller.signal).then(
      () => "resolved",
      (error: unknown) => (error instanceof DOMException && error.name === "AbortError" ? "aborted" : `rejected: ${String(error)}`),
    );
    controller.abort();
    await flush();

    expect(live(socket, FRAMES), "取消了的帧推送：要么没发出去，要么紧跟着发了 cancel").toEqual([]);
    // 调用方拿到的是取消，不会一直挂着。
    await expect(Promise.race([settled, flush().then(() => "pending")])).resolves.toBe("aborted");
  });

  it("连接还在建：取消之后连接才连上，也不留下这路订阅", async () => {
    const client = await load();
    const controller = new AbortController();
    const settled = client.rustStream(FRAMES, PARAMS, () => {}, controller.signal).then(
      () => "resolved",
      (error: unknown) => (error instanceof DOMException && error.name === "AbortError" ? "aborted" : `rejected: ${String(error)}`),
    );
    for (let tries = 0; sockets.length < 1 && tries < 50; tries += 1) await flush();
    controller.abort();
    sockets[0]!.accept();
    await flush();

    expect(live(sockets[0]!, FRAMES)).toEqual([]);
    await expect(Promise.race([settled, flush().then(() => "pending")])).resolves.toBe("aborted");
  });

  it("对照：发出之后再取消，照常发 cancel", async () => {
    const client = await load();
    const controller = new AbortController();
    void client.rustStream(FRAMES, PARAMS, () => {}, controller.signal).catch(() => {});
    for (let tries = 0; sockets.length < 1 && tries < 50; tries += 1) await flush();
    const socket = sockets[0]!;
    socket.accept();
    await flush();
    expect(live(socket, FRAMES)).toHaveLength(1);

    controller.abort();
    await flush();

    expect(live(socket, FRAMES)).toEqual([]);
  });
});
