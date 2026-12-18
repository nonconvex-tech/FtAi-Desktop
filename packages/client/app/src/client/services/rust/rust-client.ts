/**
 * 渲染进程与 Rust 宿主（docs/architecture.md）的连接点：只有服务层持有它。
 *
 * 协议是 WebSocket 上的 JSON 帧（宿主侧 apps/rust-host/crates/remote）：请求 `{id, method, params}`，应答
 * `{id, result}` 或 `{id, error: {code, message}}`；流式方法先推若干 `{id, item}` 再以应答结束；`{cancel: id}` 取消。
 * 地址经主进程的 `hostIpc.rustEndpoint` 取得；宿主重启后端口会变，连接断开后下一次调用重新取地址再连。
 *
 * 远程设备：调用落在哪台设备由 {@link placement} 按参数里的会话、项目 id 判断，
 * 订阅类的方法由调用方显式给出设备。落在远程设备上的调用交给远程设备的连接（remote-devices.ts 经 {@link useRemoteTransport}
 * 装上），帧的格式相同，经本机宿主的 `ftaiRemoteControl` 转过去；这里不 import 它，免得两个模块互相引用。
 *
 * 所有权：本模块实例就是「这一代客户端」，与启动图里应用这一行的一次物化同寿。加载器换代时撤销这一行、丢掉物化的模块
 * 再重新求值（packages/client/shell/src/entries.ts），新一代是另一份模块状态。连接、进行中的调用与常驻订阅都属于这一代，
 * 这一行撤销时由应用的入口调 {@link releaseRustClient} 结束（client/index.ts），之后不再重开。生产里这一行不换代。
 */
import { hostIpc } from "@shared/ipc/host";
import { call } from "@/lib/ipc";
import { deviceOf } from "./placement";

/** 宿主返回的失败：稳定的错误码加说明；`details` 是界面翻译时要用的参数（没有时为 undefined）。 */
export class RustHostError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "RustHostError";
  }
}

type Frame =
  | { id: number; result: unknown }
  | { id: number; error: { code: string; message: string; details?: unknown } }
  | { id: number; item: unknown };

interface Pending {
  onItem?: (item: unknown) => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Connection {
  socket: WebSocket;
  pending: Map<number, Pending>;
}

/** 远程设备的连接：把一次调用发到那台设备，语义同本机（推送交给 `onItem`、应答兑现、失败拒绝、`signal` 取消）。 */
export interface RemoteTransport {
  invoke(device: string, method: string, params: unknown, onItem: ((item: unknown) => void) | undefined, signal: AbortSignal): Promise<unknown>;
}

let remoteTransport: RemoteTransport | undefined;

/** 装上远程设备的连接（remote-devices.ts 在模块求值时调用）。 */
export function useRemoteTransport(transport: RemoteTransport): void {
  remoteTransport = transport;
}

/** 这一代客户端的寿命，{@link releaseRustClient} 中止它。 */
const generation = new AbortController();
let connecting: Promise<Connection> | undefined;
let current: Connection | undefined;
let nextId = 1;

/** 连接结束的原因：这一代已释放时是取消（AbortError），否则是宿主断开。 */
function ended(message: string): Error {
  return generation.signal.aborted ? generation.signal.reason as Error : new RustHostError("disconnected", message);
}

async function open(): Promise<Connection> {
  const url = await call(hostIpc.rustEndpoint);
  // 取地址期间这一代结束了：不再建连接
  generation.signal.throwIfAborted();
  const socket = new WebSocket(url);
  const connection: Connection = { socket, pending: new Map() };
  const settle = (reason: Error) => {
    for (const pending of connection.pending.values()) pending.reject(reason);
    connection.pending.clear();
  };
  let refuse: (reason: Error) => void = () => {};
  // 这一代结束：不等关闭事件，立即结束等 open 的与进行中的调用再关连接；之后到的 open 与帧找不到调用，碰不到任何回调
  const release = () => {
    const reason = generation.signal.reason as Error;
    refuse(reason);
    settle(reason);
    socket.close();
  };
  generation.signal.addEventListener("abort", release, { once: true });
  socket.addEventListener("message", (message: MessageEvent<string>) => {
    const frame = JSON.parse(message.data) as Frame;
    const pending = connection.pending.get(frame.id);
    if (pending === undefined) return;
    if ("item" in frame) pending.onItem?.(frame.item);
    else {
      connection.pending.delete(frame.id);
      if ("error" in frame) pending.reject(new RustHostError(frame.error.code, frame.error.message, frame.error.details));
      else pending.resolve(frame.result);
    }
  });
  socket.addEventListener("close", () => {
    generation.signal.removeEventListener("abort", release);
    // 宿主退出或重启：进行中的调用全部失败，下一次调用重新连接
    if (connecting !== undefined && current === connection) connecting = undefined;
    settle(ended("rust host connection closed"));
  });
  await new Promise<void>((resolve, reject) => {
    refuse = reject;
    socket.addEventListener("open", () => { resolve(); }, { once: true });
    socket.addEventListener("error", () => { reject(ended("cannot connect to rust host")); }, { once: true });
  });
  return connection;
}

function connection(): Promise<Connection> {
  // 连接已关闭但还没来得及清掉（关闭事件尚未派发）：重新连
  if (current !== undefined && current.socket.readyState > WebSocket.OPEN) {
    connecting = undefined;
    current = undefined;
  }
  connecting ??= open().then(
    (opened) => (current = opened),
    (error: unknown) => {
      connecting = undefined;
      throw error;
    },
  );
  return connecting;
}

function send(target: Connection, frame: unknown): void {
  target.socket.send(JSON.stringify(frame));
}

/**
 * 发一个请求，等它的应答；流式方法的推送交给 `onItem`。`signal` 中止时通知宿主取消并以 AbortError 拒绝。
 * `device` 显式给出设备；没给时按参数里的会话、项目 id 找，找不到就是本机。
 */
async function invoke(method: string, params: unknown, onItem: ((item: unknown) => void) | undefined, signal: AbortSignal | undefined, device?: string): Promise<unknown> {
  signal?.throwIfAborted();
  // 这一代结束后的调用直接拒绝，不再连接
  generation.signal.throwIfAborted();
  const remote = device ?? deviceOf(params);
  if (remote !== undefined) {
    if (remoteTransport === undefined) throw new RustHostError("disconnected", `no connection to device ${remote}`);
    return await remoteTransport.invoke(remote, method, params, onItem, AbortSignal.any([generation.signal, ...(signal ? [signal] : [])]));
  }
  const target = await connection();
  // 等连接期间这一代结束了：连接已关、调用已清，不再登记
  generation.signal.throwIfAborted();
  // 等连接期间调用方已经取消了：不发请求。已中止的信号上挂监听永远不会触发，请求照发却再不发 cancel，宿主的流会一直开着。
  if (signal?.aborted) throw abortReason(signal.reason);
  const id = nextId++;
  return new Promise<unknown>((resolve, reject) => {
    const abort = () => {
      if (!target.pending.delete(id)) return;
      send(target, { cancel: id });
      reject(abortReason(signal?.reason));
    };
    target.pending.set(id, {
      onItem,
      resolve: (value) => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", abort);
        reject(error);
      },
    });
    signal?.addEventListener("abort", abort, { once: true });
    send(target, { id, method, params });
  });
}

/** 调用一个请求/应答方法。`signal` 中止时通知宿主取消并以 AbortError 拒绝；`device` 见 {@link invoke}。 */
export async function rustRequest<T>(method: string, params: unknown = null, signal?: AbortSignal, device?: string): Promise<T> {
  return await invoke(method, params, undefined, signal, device) as T;
}

/**
 * 调用一个流式方法：每条推送交给 `onItem`，流正常结束时兑现、出错时拒绝。`signal` 中止时通知宿主取消并以 AbortError 拒绝；
 * `device` 见 {@link invoke}。
 */
export async function rustStream<T>(method: string, params: unknown, onItem: (item: T) => void, signal?: AbortSignal, device?: string): Promise<void> {
  await invoke(method, params, onItem as (item: unknown) => void, signal, device);
}

/** 取消调用时给调用方的拒绝原因：调用方给了 Error 就原样用，否则统一成 AbortError。 */
export function abortReason(reason: unknown): Error {
  return reason instanceof Error ? reason : new DOMException("aborted", "AbortError");
}

/** 等 `ms` 毫秒，`signal` 中止时提前结束。 */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * 常驻订阅一个流式方法：断开（宿主重启、远程设备断线）后按退避重新订阅，直到返回的函数被调用或这一代结束。
 * 用于目录、审批请求这类页面整个生命周期都要跟随的推送；`device` 给出时订阅那台远程设备上的。
 * `params` 可以是每次重订前求值的函数，便于像 `session.follow` 这类带游标的流在断线重连时从最新序号接着补放，
 * 而不是反复从初始参数重放全量历史。
 */
export function rustWatch<T>(
  method: string,
  params: unknown | (() => unknown),
  onItem: (item: T) => void,
  device?: string,
  /** 在重订前撤下依赖实时状态的操作。返回 false 表示宿主不支持，结束本次订阅。 */
  onInterrupted?: (error?: unknown) => boolean,
): () => void {
  const controller = new AbortController();
  // 自己撤销与这一代结束都让它停下，退避中的等待也立即醒来
  const signal = AbortSignal.any([controller.signal, generation.signal]);
  void (async () => {
    let delay = 500;
    while (!signal.aborted) {
      try {
        const currentParams = typeof params === "function" ? (params as () => unknown)() : params;
        await rustStream(method, currentParams, (item: T) => {
          delay = 500;
          onItem(item);
        }, signal, device);
        if (signal.aborted || onInterrupted?.() === false) return;
      } catch (error) {
        if (signal.aborted || onInterrupted?.(error) === false) return;
        console.warn(`[RustHost] ${method} interrupted, resubscribing:`, error);
      }
      await pause(delay, signal);
      delay = Math.min(delay * 2, 10_000);
    }
  })();
  return () => { controller.abort(); };
}

/**
 * 结束这一代客户端，可以重复调用：本代的连接全部关闭（包括还在取地址、等 open 的），进行中的请求与流以 AbortError 结束，
 * 常驻订阅不再重订、退避中的立即醒来；之后的调用直接以 AbortError 拒绝，不再连接。
 *
 * 以 AbortError 而不是 `disconnected` 结束：`rustWatch` 与 remote 桥的断线重开都当作取消，不重试。只解绑这个客户端：宿主
 * 只结束这一条连接上的调用与流，运行中的轮次与别的连接不受影响。
 */
export function releaseRustClient(): void {
  generation.abort(new DOMException("rust client released", "AbortError"));
}
