import type { ChromeApi, NativePort } from "./chrome-api";
import { createExtensionMethods } from "./methods";
import type { ConversationGroups } from "./groups";
import { DebuggerSessions, type ChromeDebuggerHost } from "./debugger";
import { ExternalBrowserRpc } from "../../../packages/shared/browser/external/rpc";
import {
  EXTERNAL_BROWSER_HEARTBEAT_INTERVAL_MS, EXTERNAL_BROWSER_HEARTBEAT_TIMEOUT_MS,
  EXTERNAL_BROWSER_PROTOCOL_VERSION, ExternalBrowserError, isInstanceId, isRecord,
  protocolUpgradeTarget, type RpcNotifications,
} from "../../../packages/shared/browser/external/protocol";
import { fitReadResponse } from "./message-size";

// 对齐参考扩展：活跃 worker 每 5 秒重试，回收后由 30 秒闹钟唤醒，不做退避。
const RETRY_MS = 5_000;
const ALARM_PERIOD_MINUTES = 0.5;
const SESSION_KEY = "ftaiBrowserConnection";
type StopReason = "extension_update_required" | "superseded";
type Attempt = { port: NativePort; rpc: ExternalBrowserRpc; ready: boolean; heartbeat?: ReturnType<typeof setInterval> };

export class BrowserExtensionConnection {
  readonly notifications: RpcNotifications = {
    "connection.superseded": () => this.halt("superseded"),
  };
  private readonly alarmName: string;
  private initialization?: Promise<void>;
  private initialized = false;
  private instanceId = "";
  private stopped?: StopReason;
  private connecting = false;
  private attempt?: Attempt;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private ensuringAlarm?: Promise<void>;

  private readonly debuggers?: Pick<DebuggerSessions, "attachNotifier" | "shutdown" | "send" | "turnEnd"> & Partial<Pick<DebuggerSessions, "cleanupStale">>;

  /**
   * groups 由 background 顶层构造后传入，所有连接共用；不传时每次连接各建一个（只给测试用）。
   *
   * 调试器会话：不显式传入时，有 groups 且 Chrome 提供了调试器接口就在这里建一个——
   * 它要注册 debugger.onEvent / onDetach 与 tabs.onCreated，MV3 worker 被回收后靠这些事件被唤醒，
   * 所以必须和 groups 一样在 background 顶层、构造连接对象的同一时刻同步建好。
   */
  constructor(
    private readonly chrome: ChromeApi, private readonly hostName: string, private readonly userAgent: string,
    private readonly groups?: ConversationGroups,
    debuggers?: Pick<DebuggerSessions, "attachNotifier" | "shutdown" | "send" | "turnEnd"> & Partial<Pick<DebuggerSessions, "cleanupStale">>,
  ) {
    this.alarmName = `ftai-browser-reconnect:${hostName}`;
    const host = chrome as unknown as Partial<ChromeDebuggerHost>;
    this.debuggers = debuggers ?? (groups && host.debugger && host.tabs?.onCreated
      ? new DebuggerSessions(chrome as unknown as ChromeDebuggerHost, groups, () => this.instanceId)
      : undefined);
  }

  /** 当前实例 ID；连接初始化之前是空字符串。 */
  get currentInstanceId(): string { return this.instanceId; }

  start(): Promise<void> {
    // 顶层启动、onStartup 与冷启动闹钟可能同轮抵达，共用初始化及首轮握手。
    return this.initialization ??= this.initialize();
  }

  private async initialize(): Promise<void> {
    const stored = (await this.chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
    // 实例身份跨 worker 回收保留，普通重连不产生新实例；attempted 标记不阻止连接。
    this.instanceId = isRecord(stored) && isInstanceId(stored.instanceId) ? stored.instanceId : crypto.randomUUID();
    if (isRecord(stored) && (stored.stopped === "superseded" || stored.stopped === "extension_update_required")) {
      this.stopped = stored.stopped;
    }
    await this.persist();
    this.initialized = true;
    if (this.stopped) { await this.clearAlarm(); return; }
    await this.connect();
  }

  handleAlarm(alarm: { name: string }): void {
    if (alarm.name !== this.alarmName) return;
    if (!this.initialized) {
      void this.start().catch(this.reportStorageFailure);
      return;
    }
    if (this.stopped || this.attempt?.ready) { void this.clearAlarm(); return; }
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (!this.initialized || this.stopped || this.connecting || this.attempt) return;
    this.connecting = true;
    this.clearTimer();
    let attempt: Attempt | undefined;
    try {
      const info = {
        name: "Chrome", version: /Chrome\/([\d.]+)/.exec(this.userAgent)?.[1] ?? "",
        extensionVersion: this.chrome.runtime.getManifest().version, instanceId: this.instanceId,
      };
      const port = this.chrome.runtime.connectNative(this.hostName);
      const guarded = Object.fromEntries(Object.entries(createExtensionMethods(this.chrome, info, this.groups, this.debuggers as DebuggerSessions | undefined)).map(([name, handler]) => [name, (params: unknown) => {
        if (!attempt?.ready || this.attempt !== attempt) throw new ExternalBrowserError("browser_disconnected");
        return handler(params);
      }]));
      const rpc = new ExternalBrowserRpc(message => port.postMessage(message), "ext", guarded, undefined,
        () => { if (attempt) this.disconnect(attempt); }, this.notifications,
        (message, method) => fitReadResponse(message, method));
      attempt = { port, rpc, ready: false };
      const current = attempt;
      this.attempt = current;
      port.onMessage.addListener(message => {
        if (this.attempt === current) void rpc.receive(message).catch(() => this.disconnect(current));
      });
      port.onDisconnect.addListener(() => {
        // Chrome 只在回调期间提供 lastError；即使是陈旧端口也必须消费，普通离线不报未处理错误。
        void this.chrome.runtime.lastError;
        this.disconnect(current, false);
      });
      const result = await rpc.request("handshake", {
        protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionVersion: info.extensionVersion,
        extensionId: this.chrome.runtime.id,
        instanceId: info.instanceId, browser: { name: info.name, version: info.version },
      });
      if (!isRecord(result) || result.protocolVersion !== EXTERNAL_BROWSER_PROTOCOL_VERSION || typeof result.appVersion !== "string") {
        throw new ExternalBrowserError("protocol_version_mismatch", {
          appProtocolVersion: isRecord(result) ? result.protocolVersion : undefined,
          extensionProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
        });
      }
      // 握手响应与接管/断开可紧邻抵达；迟到成功不能清掉终止状态或复活旧端口。
      if (this.attempt === current && !this.stopped) {
        current.ready = true;
        this.debuggers?.attachNotifier((method, params) => {
          // 只往当前这条连接发；旧端口的通知出口随断开摘掉，不会串到新连接上
          if (this.attempt === current) current.rpc.notify(method, params);
        });
        this.startHeartbeat(current);
        // 后台重启后的首次握手：清掉上一个 worker 遗留的调试器（只做一次，失败无害）
        void this.debuggers?.cleanupStale?.().catch(() => {});
        // 上一个后台没收到 turn.end 就被回收时留下的 ⏳ 分组名与光晕，一并收拾掉（本后台在做的这一轮不碰）
        void this.groups?.settleStaleTurns().catch(() => {});
        this.clearTimer();
        await this.clearAlarm();
      }
    } catch (error) {
      if (error instanceof ExternalBrowserError && error.code === "protocol_version_mismatch"
        && Number.isSafeInteger(error.params.appProtocolVersion)
        && protocolUpgradeTarget(Number(error.params.appProtocolVersion), EXTERNAL_BROWSER_PROTOCOL_VERSION) === "extension") {
        await this.halt("extension_update_required");
      } else if (attempt) this.disconnect(attempt);
      // connectNative 失败、宿主退出、App 需升级或档位不匹配均继续重试；用户切换 App 档位后可自动恢复。
    } finally {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }

  private disconnect(attempt: Attempt, closePort = true): void {
    if (this.attempt !== attempt) return;
    this.attempt = undefined;
    attempt.ready = false;
    clearInterval(attempt.heartbeat);
    attempt.rpc.close();
    // 任何断开（FtAi 退出或崩溃、被接管、心跳失联、握手失败）都要立刻卸掉调试器：
    // 没有 FtAi 在管，页面上就不该再留着「已开始调试此浏览器」和光标
    this.debuggers?.attachNotifier(null);
    void this.debuggers?.shutdown().catch(() => {});
    if (closePort) {
      try { attempt.port.disconnect(); } catch { /* 已断开的 Chrome 端口无需再次清理。 */ }
    }
    this.scheduleReconnect();
  }

  /**
   * 心跳：FtAi 卡住但没退出时，端口不会断，调试器会一直挂着。
   * 每 30 秒发一次 ping，3 秒没回应就走既有的 onTimeout → disconnect，顺带卸掉调试器。
   * 任何回应（包括错误回应，比如旧版 FtAi 的 method_not_found）都说明对面活着，只有超时才算失联。
   */
  private startHeartbeat(attempt: Attempt): void {
    attempt.heartbeat = setInterval(() => {
      if (this.attempt !== attempt) return;
      // 超时由 RPC 触发 onTimeout 完成断开；这里只吞掉拒绝，错误回应不算失联
      attempt.rpc.request("ping", undefined, EXTERNAL_BROWSER_HEARTBEAT_TIMEOUT_MS).catch(() => {});
    }, EXTERNAL_BROWSER_HEARTBEAT_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.attempt) return;
    if (this.retryTimer === undefined) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        void this.connect();
      }, RETRY_MS);
    }
    // get/create 都跨异步边界：同轮多次断开只创建一份闹钟，迟到创建也要再次检查状态。
    this.ensuringAlarm ??= this.ensureAlarm().catch(() => {}).finally(() => { this.ensuringAlarm = undefined; });
  }

  private async ensureAlarm(): Promise<void> {
    const existing = await this.chrome.alarms.get(this.alarmName);
    if (this.stopped || this.attempt?.ready) return;
    if (!existing) await this.chrome.alarms.create(this.alarmName, { periodInMinutes: ALARM_PERIOD_MINUTES });
    if (this.stopped || this.attempt?.ready) await this.clearAlarm();
  }

  private clearTimer(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private async clearAlarm(): Promise<void> {
    // 闹钟服务失败不应把预期的断连变成未处理拒绝；活跃 worker 仍有独立重试定时器。
    await this.chrome.alarms.clear(this.alarmName).catch(() => {});
  }

  private async halt(reason: StopReason): Promise<void> {
    if (this.stopped) return;
    // 先在内存标停、再持久化；onDisconnect 即使先于写入完成也不能安排夺回连接的重试。
    this.stopped = reason;
    this.clearTimer();
    await this.persist().catch(this.reportStorageFailure);
    await this.clearAlarm();
    if (this.attempt) this.disconnect(this.attempt);
  }

  private persist(): Promise<void> {
    return this.chrome.storage.session.set({ [SESSION_KEY]: {
      instanceId: this.instanceId, ...(this.stopped ? { stopped: this.stopped } : {}),
    } });
  }

  private reportStorageFailure(error: unknown): void {
    console.warn("[FtAi browser] session_storage_failed", error);
  }
}

// 保留既有单次启动调用接口；background 持有控制器，以接收 Chrome 的唤醒事件。
export function connectBrowserExtension(chrome: ChromeApi, hostName: string, userAgent: string): Promise<void> {
  return new BrowserExtensionConnection(chrome, hostName, userAgent).start();
}
