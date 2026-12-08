import { connect, createServer, type Server, type Socket } from "node:net";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  EXTERNAL_BROWSER_MAX_MESSAGE_BYTES, EXTERNAL_BROWSER_PROTOCOL_VERSION, EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS,
  EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS, ExternalBrowserError,
  EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS, parseReadParams, parseReadResult,
  isRecord, parseExternalTabId, protocolUpgradeTarget,
  parseGroupParams, parseOpenParams, parseTabParams, parseDebuggerSendParams, parseTurnEndParams, parseDebuggerResumeParams, parseDebuggerNotification,
  type ExternalDebuggerNotification,
  parseGroupListResult, parseNavigationResult, parseCloseResult, parseGroupCloseResult,
  type ExternalBrowserInfo, type ExternalBrowserConnectionStatus, type ExternalNativeHostStatus, type RpcNotifications,
} from "@shared/browser/external/protocol";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import { createAppMethods } from "./methods";
import type { BrowserChannel } from "./channel";
import { isWindowsPipePath } from "./socket-path";

interface Connection {
  socket: Socket;
  rpc: ExternalBrowserRpc;
  info?: ExternalBrowserInfo;
  committed: boolean;
  rejected: boolean;
}

// 扩展自己 20 秒就会报 command_timeout，FtAi 侧多留 5 秒兜底；余量没有实测依据（与读取的 20 秒、25 秒同一做法）
const DEBUGGER_REQUEST_TIMEOUT_MS = EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS + 5_000;

/**
 * FtAi 对扩展的请求超时只算这一条请求失败——读取报 read_timeout，其余报 command_timeout；
 * 不断开连接、不拒绝别的在途请求。若超时即断线，页面被弹窗卡住的一次读取会让模型看到「Chrome 未连接」，
 * 还连带拒绝同时在等的其他请求。断线只看两件事：连接关闭（socket close），以及扩展的心跳失败
 * （扩展 3 秒等不到 ping 的回应就自己断开端口，FtAi 这边随之收到 close）。
 */
function requestTimeoutCode(method: string): "read_timeout" | "command_timeout" {
  return method === "tabs.read" ? "read_timeout" : "command_timeout";
}

export class ExternalBrowserServer {
  /**
   * 扩展发来的通知（调试事件、调试器被摘掉）；校验后分发给订阅者，坏数据丢弃。
   * 协议 6 删掉了 tabs.opened：不在这张表里的通知由 RPC 层静默丢弃，没有响应帧，连接不受影响。
   */
  readonly notifications: RpcNotifications = {
    "debugger.event": (params) => this.dispatchDebuggerNotification("debugger.event", params),
    "debugger.detached": (params) => this.dispatchDebuggerNotification("debugger.detached", params),
  };
  private readonly debuggerListeners = new Set<(event: ExternalDebuggerNotification) => void>();
  private listener?: Server;
  private opening?: Promise<void>;
  private stopping = false;
  private current?: Connection;
  private readonly connections = new Set<Connection>();
  private readonly listeners = new Set<(status: ExternalBrowserConnectionStatus) => void>();
  private status: ExternalBrowserConnectionStatus;

  constructor(private readonly options: {
    socketPath: string; appVersion: string; requestTimeoutMs?: number; supported?: boolean;
    channel?: BrowserChannel;
  }) {
    this.channel = options.channel ?? "dev";
    this.status = this.withMetadata({ state: options.supported === false ? "unsupported" : "disconnected" });
  }

  private readonly channel: BrowserChannel;
  /**
   * 本机宿主的准备状态，由宿主安装器经 setNativeHost 写入，随连接状态一起推送。
   * 安装器还没开始检查时缺省，界面按「正在准备」显示。
   */
  private nativeHost?: ExternalNativeHostStatus;

  private withMetadata<T extends ExternalBrowserConnectionStatus>(status: T): T {
    return { ...status, channel: this.channel, ...(this.nativeHost ? { nativeHost: this.nativeHost } : {}) } as T;
  }

  start(): Promise<void> {
    if (this.options.supported === false) return Promise.resolve();
    return this.opening ??= this.open();
  }

  private async open(): Promise<void> {
    const namedPipe = isWindowsPipePath(this.options.socketPath);
    if (!namedPipe) {
      const directory = dirname(this.options.socketPath);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const metadata = await lstat(directory);
      if (!metadata.isDirectory() || metadata.uid !== process.getuid?.()) throw new Error("browser_socket_directory_invalid");
      // macOS 的 UDS 隔离依赖父目录不可遍历；只给 socket 本身设 0600 不够。
      await chmod(directory, 0o700);
      await this.removeStaleSocket();
    }
    if (this.stopping) return;
    const listener = createServer((socket) => this.accept(socket));
    this.listener = listener;
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { listener.off("listening", ready); reject(error); };
      const ready = () => { listener.off("error", failed); resolve(); };
      listener.once("error", failed); listener.once("listening", ready);
      listener.listen(this.options.socketPath);
    });
    listener.on("error", () => { void this.stop(); });
    if (!namedPipe) {
      await chmod(this.options.socketPath, 0o600);
    }
  }

  private async removeStaleSocket(): Promise<void> {
    const path = this.options.socketPath;
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!existing) return;
    // 不删除同名普通文件/符号链接，也不拔掉仍存活的另一个 App 的监听端点。
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("browser_socket_path_occupied");
    const stale = await new Promise<boolean>((resolve, reject) => {
      const probe = connect(path);
      probe.setTimeout(EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS, () => { probe.destroy(); reject(new Error("browser_socket_probe_timeout")); });
      probe.once("connect", () => { probe.destroy(); resolve(false); });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        probe.destroy();
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(true);
        else reject(error);
      });
    });
    if (!stale) throw new Error("browser_socket_in_use");
    await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }

  private accept(socket: Socket): void {
    if (this.stopping) { socket.destroy(); return; }
    const connection = { socket, committed: false, rejected: false } as Connection;
    const timeout = this.options.requestTimeoutMs ?? EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS;
    const handshakeTimer = setTimeout(() => socket.destroy(), timeout);
    const methods = createAppMethods({
      appVersion: this.options.appVersion,
      channel: this.channel,
      onHandshake: (params) => {
        if (connection.info) throw new ExternalBrowserError("invalid_params");
        connection.info = { ...params.browser, instanceId: params.instanceId, extensionVersion: params.extensionVersion };
      },
      onMismatch: (extensionProtocolVersion) => {
        connection.rejected = true;
        // 不让失败的新连接覆盖仍在工作的旧连接；未连接时保留错误直到下一次成功握手。
        if (!this.current) this.setStatus({ state: "version_mismatch",
          upgrade: protocolUpgradeTarget(EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionProtocolVersion)!,
          appProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionProtocolVersion });
      },
      onChannelMismatch: () => {
        // 复用既有拒绝握手的收尾：先写错误响应再断开；不推状态，避免异档重试扰动设置页。
        connection.rejected = true;
        console.info("[FtAi browser] extension_channel_mismatch", { channel: this.channel });
      },
    });
    connection.rpc = new ExternalBrowserRpc((message) => {
      if (socket.destroyed || socket.writableEnded) throw new ExternalBrowserError("browser_disconnected");
      const line = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(line) > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES + 1
        || socket.writableLength > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) {
        socket.destroy(); throw new ExternalBrowserError("browser_disconnected");
      }
      socket.write(line);
    }, "app", methods, timeout, () => {}, this.notifications, undefined, requestTimeoutCode);
    this.connections.add(connection);
    let buffer = Buffer.alloc(0);
    let processing = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let newline: number;
      while ((newline = buffer.indexOf(10)) >= 0) {
        if (newline > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) { socket.destroy(); return; }
        const line = buffer.subarray(0, newline).toString("utf8");
        buffer = buffer.subarray(newline + 1);
        // 串行处理同一连接的帧，握手响应写出后才公布 connected，避免查询先于握手抵达。
        processing = processing.then(async () => {
          if (socket.destroyed || connection.rejected) return;
          let message: unknown;
          try { message = JSON.parse(line); }
          catch { connection.rpc.sendError(null, -32700, "parse_error"); return; }
          await connection.rpc.receive(message);
          if (connection.rejected) { clearTimeout(handshakeTimer); socket.end(); return; }
          if (connection.info && !connection.committed && !socket.destroyed) {
            clearTimeout(handshakeTimer);
            const previous = this.current;
            this.current = connection;
            connection.committed = true;
            if (previous) {
              // 通知必须排在 EOF 之前：end 等待写队列排空，不能紧跟 destroy 丢掉末帧。
              // 新连接已经成为 current，旧连接的 close 不会清空新连接状态。
              try {
                previous.rpc.notify("connection.superseded");
                previous.rpc.close();
                previous.socket.end(() => previous.socket.destroy());
              } catch { this.disconnect(previous); }
            }
            this.setStatus({ state: "connected", browser: connection.info });
          }
        }).catch(() => { socket.destroy(); });
      }
      if (buffer.length > EXTERNAL_BROWSER_MAX_MESSAGE_BYTES) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      this.disconnect(connection);
      this.connections.delete(connection);
    });
  }

  private disconnect(connection: Connection): void {
    connection.rpc.close(); connection.socket.destroy();
    // 旧连接的迟到 close 不得把刚刚接替它的新实例清成 disconnected。
    if (this.current === connection) {
      this.current = undefined;
      this.setStatus({ state: "disconnected" });
    }
  }

  getStatus(): ExternalBrowserConnectionStatus { return structuredClone(this.status); }
  /** 更新宿主状态，沿用 statusChanged 推送给设置页，不另开通道。 */
  setNativeHost(status: ExternalNativeHostStatus): void {
    this.nativeHost = status;
    this.status = this.withMetadata(this.status);
    for (const listener of this.listeners) listener(this.getStatus());
  }
  subscribe(listener: (status: ExternalBrowserConnectionStatus) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private setStatus(status: ExternalBrowserConnectionStatus): void {
    this.status = this.withMetadata(status);
    for (const listener of this.listeners) listener(this.getStatus());
  }
  private connected(): Connection & { info: ExternalBrowserInfo } {
    if (!this.current?.info) throw new ExternalBrowserError("browser_disconnected");
    return this.current as Connection & { info: ExternalBrowserInfo };
  }

  /** 标签页 ID 属于旧 Chrome 实例时直接拒绝，不把同号请求送进新扩展（Chrome 重启会复用数字 ID）。 */
  private assertCurrentInstance(connection: Connection & { info: ExternalBrowserInfo }, tabId: string): void {
    if (parseExternalTabId(tabId)!.instanceId !== connection.info.instanceId) throw new ExternalBrowserError("tab_not_found");
  }
  private async request(connection: Connection, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const result = await connection.rpc.request(method, params, timeoutMs);
    if (this.current !== connection) throw new ExternalBrowserError("browser_disconnected");
    return result;
  }

  // 以对话分组为边界的方法；分组边界由扩展强制，这里只校验参数、实例与返回。
  async groupList(params: unknown) {
    const parsed = parseGroupParams(params);
    const connection = this.connected();
    return parseGroupListResult(await this.request(connection, "group.list", parsed), connection.info.instanceId);
  }
  // 打开和导航要等页面加载（扩展最多等 20 秒），和读页一样用 25 秒兜底，而不是 10 秒的查询兜底。
  async openTab(params: unknown) {
    const parsed = parseOpenParams(params);
    const connection = this.connected();
    return parseNavigationResult(await this.request(connection, "tabs.open", parsed, EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS), connection.info.instanceId);
  }
  async readTab(params: unknown) {
    const parsed = parseReadParams(params);
    const connection = this.connected();
    this.assertCurrentInstance(connection, parsed.tabId);
    // 扩展先在 20 秒返回业务超时；扩展本身无响应超过 25 秒兜底时报 read_timeout，连接保留。
    return parseReadResult(await this.request(connection, "tabs.read", parsed, EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS), parsed.tabId);
  }
  async closeTab(params: unknown) {
    const parsed = parseTabParams(params);
    const connection = this.connected();
    this.assertCurrentInstance(connection, parsed.tabId);
    return parseCloseResult(await this.request(connection, "tabs.close", parsed), parsed.tabId);
  }
  async closeGroup(params: unknown) {
    // 收尾只需要对话 ID；标题只是为了复用同一套对话 ID 校验
    const { conversationId } = parseGroupParams({ ...(isRecord(params) ? params : {}), title: "" });
    const connection = this.connected();
    return parseGroupCloseResult(await this.request(connection, "group.close", { conversationId }));
  }
  // 调试命令转发、一轮结束与扩展通知订阅。分组边界、命令白名单由扩展强制，这里只校验形状与实例。
  async debuggerSend(params: unknown): Promise<unknown> {
    const parsed = parseDebuggerSendParams(params);
    const connection = this.connected();
    this.assertCurrentInstance(connection, parsed.tabId);
    return await this.request(connection, "debugger.send", parsed, DEBUGGER_REQUEST_TIMEOUT_MS);
  }
  async turnEnd(params: unknown): Promise<unknown> {
    // 一轮结束下发对话 ID 与标题（协议 8 起扩展用标题写 ✅ 分组名），其余字段一律不下发
    const parsed = parseTurnEndParams(params);
    return await this.request(this.connected(), "turn.end", parsed);
  }
  /**
   * 用户在这个对话里亲手发了消息，FtAi 解除了「已取消」——让扩展也清掉这个对话本轮的取消标记，
   * 同一轮里接下来的 Chrome 操作才能真正执行（否则扩展要到 turn.end 才复位，照样拒绝）。只下发对话 ID。
   */
  async resumeControl(params: unknown): Promise<unknown> {
    const parsed = parseDebuggerResumeParams(params);
    return await this.request(this.connected(), "debugger.resume", parsed);
  }
  subscribeDebugger(listener: (event: ExternalDebuggerNotification) => void): () => void {
    this.debuggerListeners.add(listener);
    return () => { this.debuggerListeners.delete(listener); };
  }
  private dispatchDebuggerNotification(name: "debugger.event" | "debugger.detached", params: unknown): void {
    const instanceId = this.current?.info?.instanceId;
    if (!instanceId) return;
    const event = parseDebuggerNotification(name, params, instanceId);
    if (!event) return;
    // 订阅者各自出错互不影响
    for (const listener of [...this.debuggerListeners]) {
      try { listener(event); } catch { /* 订阅者自己的问题 */ }
    }
  }
  async browserInfo(): Promise<ExternalBrowserInfo> {
    const connection = this.connected();
    const result = await connection.rpc.request("browser.info");
    if (this.current !== connection) throw new ExternalBrowserError("browser_disconnected");
    if (!isRecord(result) || result.instanceId !== connection.info.instanceId
      || result.name !== "Chrome" || typeof result.version !== "string" || typeof result.extensionVersion !== "string") {
      throw new ExternalBrowserError("invalid_params");
    }
    return result as unknown as ExternalBrowserInfo;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const connection of this.connections) this.disconnect(connection);
    await this.opening?.catch(() => {});
    const listener = this.listener;
    this.listener = undefined;
    if (listener?.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}
