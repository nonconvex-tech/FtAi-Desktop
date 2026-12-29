/**
 * 远程设备：这台桌面端当控制端连着的同账号被控端。经本机宿主的
 * `ftaiRemoteControl`（宿主侧 apps/rust-host/plugins/remote-control/src/controller.rs）连接，宿主协议的帧原样经它转发。
 *
 * - 用户加过的设备记在本机偏好（{@link DEVICES_KEY}），启动时自动连；断开后按退避重连（已配对的免确认）。哪些失败停下、
 *   等用户操作，由 lib/remote-device-status.ts 的错误码表决定（配对被拒或过期、被对方移除、版本太旧、没登录等）。
 * - 对方的身份没核对上时（第一次连、或长期公钥变了）停下，用户确认后才连（{@link remoteDeviceService.verify}）：设备编号由中转
 *   给出，只凭它与对方自己的说法，分不清是不是用户的那台机器。
 * - 偏好读不出来时不当作没加过设备：报「读取失败」、给重试（{@link remoteDeviceService.reload}），读成功之前拒绝改动，
 *   免得新加的一台把原有的设备覆盖掉。改动先写盘、写成功了才改内存（{@link commit}），失败时界面与偏好一致。
 * - 管理端判为这个账号不能用远程控制时（{@link remoteDeviceService.setAvailable}）全部断开、不再列出，加过的设备仍留在偏好里，
 *   恢复可用后自动连回。还没读到可不可用之前不连，免得先连一次、以「没有这个方法」失败后再消失。
 * - 一台设备一条连接。连接中或等配对时到的调用先等着，最多等 {@link READY_TIMEOUT}，之后以 `device-timeout` 失败；
 *   连接断开时进行中的调用与流都以 `disconnected` 失败，常驻订阅由 `rustWatch` 重订。断开期间到的调用立即失败，不排队。
 * - 远程设备上的调用 id 在这里另编，与本机连接的互不相干。
 * - 添加新机器（{@link remoteDeviceService.startJoin}）：宿主生成添加码，界面把它放进安装命令；新机器上线后带着这次添加
 *   加进来（{@link DeviceJoin}），握手时免人工配对。添加只在这条连接活着时带着，不存进偏好。
 *
 * 本模块求值时把自己装进宿主连接（{@link useRemoteTransport}）：会话与项目落在远程设备上的调用由宿主连接转到这里。
 */
import { persistenceServiceElectron as persistence } from "@/services/impl/persistence.service.electron";
import { RemoteJoinError, type RemoteJoinErrorCode } from "@/services/remote-devices.service";
import type { RemoteConnectEvent, RemoteDevice, RemoteHostInfo, RemoteJoinEvent, RemoteJoinKey, RemoteJoinStart } from "@/types/host/remote-control";
import { logger } from "@/lib/logger";
import { deviceError, needsVerification } from "@/lib/remote-device-status";
import { forgetDevice } from "./placement";
import { RustHostError, abortReason, pause, rustRequest, rustStream, useRemoteTransport } from "./rust-client";

export type { RemoteDevice };

/** 本机偏好里加过的设备。 */
const DEVICES_KEY = "remote-control:devices";
/**
 * 加过的设备只认主进程偏好里的那一份：读写失败时报错，不退回浏览器存储（那里读到的是空的或旧的，当成真的会覆盖原有的设备）。
 */
const DESKTOP_ONLY = { requireDesktopCommit: true };
/** 连接中、等配对时到的调用最多等这么久：用户在那台设备上迟迟不确认、或一直连不上时，调用不能无限挂着。 */
const READY_TIMEOUT = 30_000;
/** 被控端等本机确认配对的时长，与宿主 plugins/remote-control/src/pairing.rs 的 `PAIRING_TTL` 一致；事件里不带到期时刻，从收到时算起。 */
const PAIRING_TTL = 120_000;
const ERROR_PREFIX = "ftai-remote-control/";

/** 加过的一台设备（存进偏好的形状）。 */
export interface SavedDevice {
  serverId: string;
  name: string;
  os: string;
  /** 加进来时账号登记里的宿主版本；更早加的、登记里没有的没有这一项。 */
  appVersion?: string | null;
}

export type RemoteDeviceStatus =
  /** `after` 是上一次连接失败的错误码：自动重连时带着，界面说「正在重新连接」而不是在失败与连接中之间来回闪。 */
  | { kind: "connecting"; after?: string }
  /** 等被控端本机确认：把验证码显示给用户，到那台设备上输入。`expiresAt` 是验证码失效的时刻（毫秒时间戳）。 */
  | { kind: "pairing"; code: string; expiresAt: number }
  | { kind: "ready"; methods: readonly string[] }
  /**
   * `code` 是稳定的错误码（去掉 `ftai-remote-control/`）；`retrying` 为真时正在按退避重连，`retryAt` 是下一次重连的时刻
   * （毫秒时间戳），界面据此显示倒计时。
   */
  | { kind: "failed"; code: string; retrying: boolean; retryAt?: number };

export interface RemoteDeviceState extends SavedDevice {
  status: RemoteDeviceStatus;
  /** 最近一次知道的宿主版本：连上之前是账号登记里的，连上后是被控端自己报的；都没有时没有这一项。 */
  appVersion?: string | null;
  /** 这台设备是用添加码接进来的、双方都验证过：共享给它的托管凭据去向。不是这样接进来的没有这一项。 */
  joined?: RemoteJoinKey;
  /** 连接就绪后被控端经 E2E 报回的环境摘要（版本、系统架构、局域网 IP 与运行模式）。 */
  hostInfo?: RemoteHostInfo | null;
  /** 最近一次连接就绪的毫秒时间戳；未就绪时为 null。 */
  connectedAt?: number | null;
}

/** 这台设备是哪一次添加接进来的（`startJoin` 给的编号），以及要不要把本机托管凭据共享给它。 */
export interface DeviceJoin {
  joinId: string;
  shareCredential: boolean;
}

/** 添加新机器的两个方法的失败翻成 {@link RemoteJoinError}；中止原样抛。 */
const JOIN_ERRORS: Record<string, RemoteJoinErrorCode> = {
  "ftai-account/signed-out": "signedOut",
  "ftai-remote-control/signed-out": "signedOut",
  "ftai-account/unreachable": "unreachable",
  "ftai-remote-control/device-offline": "offline",
};

function joinError(error: unknown): unknown {
  return error instanceof RustHostError ? new RemoteJoinError(JOIN_ERRORS[error.code] ?? "failed") : error;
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

/** 一台设备的连接：一次次连接尝试，就绪时登记连接号，帧按 id 交给进行中的调用。 */
class Link {
  status: RemoteDeviceStatus = { kind: "connecting" };
  joined: RemoteJoinKey | undefined;
  hostInfo: RemoteHostInfo | null = null;
  appVersion: string | null | undefined;
  connectedAt: number | null = null;
  private connection: number | undefined;
  /** 这一次连接尝试；{@link restart} 中止它，好立刻重来。 */
  private attempt = new AbortController();
  private restarting = false;
  /** 上一次连接因身份没核对上而停下时，对方出示的长期公钥；{@link verify} 记下的就是这一把。 */
  private shownKey: string | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly stopping = new AbortController();
  /** 等就绪的调用；就绪或这一次尝试失败时叫醒。 */
  private waiters: Array<() => void> = [];
  /** 用户点重试：从停下或退避里醒来。 */
  private wake: (() => void) | undefined;

  constructor(readonly device: SavedDevice, private readonly changed: () => void, private join?: DeviceJoin) {
    this.appVersion = device.appVersion;
    void this.run();
  }

  /** 账号登记里的宿主版本。连着时以被控端自己报的为准：登记可能还没更新。 */
  listed(appVersion: string | null): void {
    if (!appVersion || appVersion === this.appVersion || (this.status.kind === "ready" && this.hostInfo?.appVersion)) return;
    this.appVersion = appVersion;
    this.changed();
  }

  /** 已经加过的设备又被添加了一次（服务器重新运行了安装命令）：带着这次添加立刻重连，那一侧才等得到。 */
  rejoin(join: DeviceJoin): void {
    this.join = join;
    this.restart();
  }

  /** 丢下这一次连接尝试（或退避），立刻重新连。 */
  private restart(): void {
    this.restarting = true;
    this.attempt.abort(new DOMException("reconnecting", "AbortError"));
    this.wake?.();
  }

  stop(): void {
    this.stopping.abort(new DOMException("remote device removed", "AbortError"));
    this.settle(new RustHostError("disconnected", `device ${this.device.serverId} was removed`));
  }

  /** 控制端移除设备前尽力通知被控端同步解除配对并断流；未就绪或失败时不阻塞本机移除。 */
  async unpair(): Promise<void> {
    if (this.connection === undefined) return;
    await rustRequest("ftaiRemoteControl.unpair", { connection: this.connection }).catch(() => undefined);
  }

  /**
   * 立即重连停下的与正在退避的；正在等配对时重新发起一次，换一个新的验证码（被控端随旧连接一起撤掉旧的请求）；连着时断开重来，
   * 那台设备的环境摘要（版本、要处理的问题）只在建立连接时报。
   */
  retry(): void {
    if (this.status.kind === "pairing" || this.status.kind === "ready") this.restart();
    else this.wake?.();
  }

  /**
   * 用户确认了对方的身份，接着连。第一次连的记下它出示的公钥；身份变了的只忘掉旧的，重新走一遍第一次连接的核对：
   * 用户这时确认的是「设备重装过」，还没核对新的这一把。
   */
  async verify(): Promise<void> {
    if (this.status.kind !== "failed" || !needsVerification(this.status)) return;
    const { serverId } = this.device;
    if (this.status.code === "identity-changed") await rustRequest("ftaiRemoteControl.forgetHostKey", { serverId });
    else await rustRequest("ftaiRemoteControl.trustHostKey", { serverId, hostKey: this.shownKey });
    this.wake?.();
  }

  /** 停在这个错误码上时重连（条件解除了，例如这台电脑登录了）；别的状态不动。 */
  resume(code: string): void {
    if (this.status.kind === "failed" && this.status.code === code) this.wake?.();
  }

  private set(status: RemoteDeviceStatus): void {
    this.status = status;
    this.changed();
    if (status.kind !== "connecting" && status.kind !== "pairing") {
      for (const waiter of this.waiters.splice(0)) waiter();
    }
  }

  private settle(reason: Error): void {
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  private async run(): Promise<void> {
    const signal = this.stopping.signal;
    let delay = 1000;
    let previous: string | undefined;
    while (!signal.aborted) {
      this.set(previous === undefined ? { kind: "connecting" } : { kind: "connecting", after: previous });
      let code = "disconnected";
      let detail = "";
      this.attempt = new AbortController();
      this.restarting = false;
      try {
        // 添加已经用掉或过期时宿主照常连接，所以这条连接活着时一直带着
        await rustStream<RemoteConnectEvent>("ftaiRemoteControl.connect", { serverId: this.device.serverId, ...this.join }, (event) => this.receive(event), AbortSignal.any([signal, this.attempt.signal]));
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RustHostError) {
          code = error.code.startsWith(ERROR_PREFIX) ? error.code.slice(ERROR_PREFIX.length) : error.code;
          detail = error.message;
          this.shownKey = (error.details as { hostKey?: string } | undefined)?.hostKey;
        }
      }
      const wasReady = this.connection !== undefined;
      if (!this.restarting) {
        // 保留宿主返回的具体错误说明与当时是否已就绪，便于从渲染进程日志定位握手失败与断连原因。
        console.warn("[remote-devices] connection ended:", { serverId: this.device.serverId, code, detail, wasReady });
      }
      // 连上过就从头退避：断开多半是网络抖动
      if (wasReady) delay = 1000;
      this.connection = undefined;
      this.connectedAt = null;
      this.settle(new RustHostError("disconnected", `the connection to device ${this.device.serverId} ended (${code})`));
      if (this.restarting) {
        previous = undefined;
        continue;
      }
      const reconnect = deviceError(code).reconnect;
      this.set(reconnect ? { kind: "failed", code, retrying: true, retryAt: Date.now() + delay } : { kind: "failed", code, retrying: false });
      const woken = new Promise<void>((resolve) => { this.wake = resolve; });
      // 停下的等用户重试；其余按退避重连，用户点重试时立即重连
      await (reconnect ? Promise.race([woken, pause(delay, signal)]) : Promise.race([woken, aborted(signal)]));
      this.wake = undefined;
      // 停下后用户点了重试，是一次新的开始：不显示「重新连接」
      previous = reconnect ? code : undefined;
      delay = Math.min(delay * 2, 30_000);
    }
  }

  private receive(event: RemoteConnectEvent): void {
    if (event.type === "pairing") {
      this.set({ kind: "pairing", code: event.code, expiresAt: Date.now() + PAIRING_TTL });
      // 怎么确认配对要看对方的版本（lib/remote-device-status.ts 的 pairingMethod），而存下的可能没有（以前加的）或过时（之后
      // 升级过）：按登记里的更新。读不到时按已知的来
      void listDevices().catch(() => undefined);
    } else if (event.type === "joined") {
      this.joined = event.credential;
      this.changed();
    } else if (event.type === "ready") {
      this.connection = event.connection;
      this.hostInfo = event.hostInfo ?? this.hostInfo;
      this.appVersion = event.hostInfo?.appVersion || this.appVersion;
      this.connectedAt = Date.now();
      this.set({ kind: "ready", methods: event.methods.map((method) => method.name) });
    } else {
      const frame = event.frame as Frame;
      const pending = this.pending.get(frame.id);
      if (pending === undefined) return;
      if ("item" in frame) pending.onItem?.(frame.item);
      else {
        this.pending.delete(frame.id);
        if ("error" in frame) pending.reject(new RustHostError(frame.error.code, frame.error.message, frame.error.details));
        else pending.resolve(frame.result);
      }
    }
  }

  /** 等到就绪；连接中、等配对时最多等 {@link READY_TIMEOUT}，断开、停下或等超时时失败。 */
  private async ready(signal: AbortSignal): Promise<number> {
    const deadline = Date.now() + READY_TIMEOUT;
    while (this.connection === undefined) {
      if (this.status.kind !== "connecting" && this.status.kind !== "pairing") {
        throw new RustHostError("disconnected", `device ${this.device.serverId} is not connected`);
      }
      signal.throwIfAborted();
      const left = deadline - Date.now();
      if (left <= 0) throw new RustHostError("device-timeout", `device ${this.device.serverId} did not get ready in time`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    return this.connection;
  }

  async invoke(method: string, params: unknown, onItem: ((item: unknown) => void) | undefined, signal: AbortSignal): Promise<unknown> {
    const connection = await this.ready(signal);
    signal.throwIfAborted();
    const id = this.nextId++;
    const send = (frame: unknown) => rustRequest("ftaiRemoteControl.send", { connection, frame });
    return await new Promise<unknown>((resolve, reject) => {
      const abort = () => {
        if (!this.pending.delete(id)) return;
        void send({ cancel: id }).catch(() => {});
        reject(abortReason(signal.reason));
      };
      this.pending.set(id, {
        ...(onItem === undefined ? {} : { onItem }),
        resolve: (value) => { signal.removeEventListener("abort", abort); resolve(value); },
        reject: (error) => { signal.removeEventListener("abort", abort); reject(error); },
      });
      signal.addEventListener("abort", abort, { once: true });
      // 发不出去（连接号已失效）：这次调用失败，连接自己会结束、重连
      send({ id, method, params }).catch((error: unknown) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", abort);
        reject(error instanceof Error ? error : new RustHostError("disconnected", String(error)));
      });
    });
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** 加过的设备，按加入的先后；不可用期间也留着。 */
const saved: SavedDevice[] = [];
/** 连着（或正在连）的设备：可用时与 {@link saved} 一一对应，不可用时为空。 */
const links = new Map<string, Link>();
const handlers = new Set<DevicesHandler>();
let loading: Promise<void> | undefined;
/** 上一次读加过的设备失败了；重读成功后清掉。 */
let loadFailed = false;
/** 改加过的设备的写盘排成一队：并发的两次改动各自从上一次写完的结果改起，后写的不盖掉先写的。 */
let writing: Promise<unknown> = Promise.resolve();
/** 这个账号能不能用远程控制；还没读到时为 null，这期间不连。 */
let available: boolean | null = null;

function snapshot(): RemoteDeviceState[] {
  return [...links.values()].map((link) => ({
    ...link.device,
    status: link.status,
    appVersion: link.appVersion,
    hostInfo: link.hostInfo,
    connectedAt: link.connectedAt,
    ...(link.joined === undefined ? {} : { joined: link.joined }),
  }));
}

/** 加过的设备与连接状态的订阅；`loadFailed` 为真时读加过的设备失败了，`devices` 为空不代表没加过。 */
type DevicesHandler = (devices: readonly RemoteDeviceState[], loadFailed: boolean) => void;

function publish(): void {
  const devices = snapshot();
  for (const handler of handlers) handler(devices, loadFailed);
}

/**
 * 改加过的设备：`change` 从当前清单算出新清单（不用改时返回 undefined），先写进偏好，写成功了才换掉内存里的清单。
 * 写失败时什么也不变、错误抛给调用方。返回是否改了。
 */
function commit(change: (current: readonly SavedDevice[]) => SavedDevice[] | undefined): Promise<boolean> {
  const run = writing.then(async () => {
    const next = change(saved);
    if (next === undefined) return false;
    await persistence.set<SavedDevice[]>(DEVICES_KEY, next, DESKTOP_ONLY);
    saved.splice(0, saved.length, ...next);
    return true;
  });
  writing = run.catch(() => undefined);
  return run;
}

/** 可用时给每台加过、还没连的设备起连接；不可用时什么也不做。`join` 是刚用添加码接进来的那台（{@link DeviceJoin}）。 */
function connectSaved(join?: { serverId: string } & DeviceJoin): void {
  if (available !== true) return;
  for (const device of saved) {
    if (links.has(device.serverId)) continue;
    const joining = join?.serverId === device.serverId ? { joinId: join.joinId, shareCredential: join.shareCredential } : undefined;
    links.set(device.serverId, new Link(device, publish, joining));
  }
}

/** 断开一台设备：进行中的调用失败，它的会话与项目的落点一并忘掉。 */
function disconnect(serverId: string): void {
  const link = links.get(serverId);
  if (link === undefined) return;
  links.delete(serverId);
  link.stop();
  forgetDevice(serverId);
}

/**
 * 读出加过的设备（可用时连上）；读成功后不再读。读失败时报「读取失败」并抛出，下一次调用（重试、添加、移除）重新读：
 * 读不出来不等于没有，当成空列表的话，之后的添加会把原有的设备覆盖掉。
 */
function load(): Promise<void> {
  loading ??= (async () => {
    let stored: unknown;
    try {
      stored = await persistence.get<unknown>(DEVICES_KEY, [], DESKTOP_ONLY);
    } catch (error) {
      console.warn("[remote-devices] could not read the added devices:", error);
      loading = undefined;
      loadFailed = true;
      publish();
      throw error;
    }
    loadFailed = false;
    for (const device of Array.isArray(stored) ? stored : []) {
      if (typeof device?.serverId !== "string" || saved.some((entry) => entry.serverId === device.serverId)) continue;
      const appVersion = typeof device.appVersion === "string" ? device.appVersion : null;
      saved.push({ serverId: device.serverId, name: String(device.name ?? ""), os: String(device.os ?? ""), appVersion });
    }
    connectSaved();
    publish();
  })();
  return loading;
}

useRemoteTransport({
  async invoke(device, method, params, onItem, signal) {
    // 读不出加过的设备时这台设备也不在，下面按「没连上」失败
    await load().catch(() => undefined);
    const link = links.get(device);
    if (link === undefined) throw new RustHostError("disconnected", `device ${device} is not added`);
    return await link.invoke(method, params, onItem, signal);
  },
});

/**
 * 在每台加过的设备上各起一份订阅：新加的起，撤掉的停（`start` 返回停掉它的函数）。返回的函数停掉全部，之后不再跟随。
 * 列表类的订阅（会话目录、审批与提问、目标的变化）按设备合并时用。
 */
export function onEachDevice(start: (device: string) => () => void): () => void {
  const running = new Map<string, () => void>();
  let stopped = false;
  const unsubscribe = remoteDeviceService.onChanged((devices) => {
    if (stopped) return;
    const present = new Set(devices.map((device) => device.serverId));
    for (const [device, stop] of running) {
      if (present.has(device)) continue;
      stop();
      running.delete(device);
    }
    for (const device of present) if (!running.has(device)) running.set(device, start(device));
  });
  return () => {
    stopped = true;
    unsubscribe();
    for (const stop of running.values()) stop();
    running.clear();
  };
}

/** 此刻连着、并且开放了 `method` 的远程设备：旧版宿主没有这个方法时不去问它。 */
export function devicesSupporting(method: string): string[] {
  return snapshot().filter(({ status }) => status.kind === "ready" && status.methods.includes(method)).map((device) => device.serverId);
}

/** 同账号登记的设备；加过的顺带记下登记里的宿主版本。 */
async function listDevices(): Promise<RemoteDevice[]> {
  const devices = await rustRequest<RemoteDevice[]>("ftaiRemoteControl.devices");
  for (const device of devices) links.get(device.serverId)?.listed(device.appVersion);
  return devices;
}

export const remoteDeviceService = {
  /**
   * 这台机器能不能当控制端：远程控制插件在（没组合、停用或这个账号不可用时它的方法不存在）。看的是本机状态流的第一份推送，
   * 不出网。
   */
  async supported(): Promise<boolean> {
    const controller = new AbortController();
    try {
      await rustStream("ftaiRemoteControl.watch", null, () => { controller.abort(); }, controller.signal);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return true;
      return !(error instanceof RustHostError && error.code === "unknown_method");
    }
  },

  /** 同账号登记的设备（在线的在前）；远程控制没组合或停用时方法不存在（`unknown_method`）。 */
  async available(): Promise<RemoteDevice[]> {
    return await listDevices();
  },

  /** 从服务端注销同账号下的一条离线设备登记记录（幂等）。 */
  async deleteServer(serverId: string): Promise<void> {
    await rustRequest("ftaiRemoteControl.deleteDevice", { serverId });
  },

  /** 订阅加过的设备与它们的连接状态；订阅时立即回调一次（读出偏好之前是空列表）。 */
  onChanged(handler: DevicesHandler): () => void {
    handlers.add(handler);
    handler(snapshot(), loadFailed);
    void load().catch(() => undefined);
    return () => { handlers.delete(handler); };
  },

  /** 重读加过的设备（上一次读失败了）；结果经 {@link onChanged} 推送。 */
  reload(): void {
    void load().catch(() => undefined);
  },

  /**
   * 加一台设备并连上（不可用时只记下）；已经加过时什么也不做。`join` 说明它是刚用添加码接进来的：握手时免人工配对；
   * 已经加过的带着它立刻重连。读不出加过的设备、写不进偏好时抛错，什么也不变。
   */
  async add(device: SavedDevice, join?: DeviceJoin): Promise<void> {
    await load();
    const entry = { serverId: device.serverId, name: device.name, os: device.os, appVersion: device.appVersion ?? null };
    const added = await commit((current) => (current.some((item) => item.serverId === entry.serverId) ? undefined : [...current, entry]));
    if (!added) {
      if (join) links.get(device.serverId)?.rejoin(join);
      return;
    }
    connectSaved(join && { serverId: device.serverId, ...join });
    publish();
  },

  /** 开始添加一台新机器：宿主生成添加码并登记，`code` 放进给用户复制的安装命令。失败抛 {@link RemoteJoinError}。 */
  async startJoin(): Promise<RemoteJoinStart> {
    try {
      return await rustRequest<RemoteJoinStart>("ftaiRemoteControl.startJoin");
    } catch (error) {
      throw joinError(error);
    }
  },

  /**
   * 跟着一次添加：新机器发起登录、用户确认、新机器上线各回调一次。`online`、`denied`、`expired` 之后结束；
   * 失败抛 {@link RemoteJoinError}，`signal` 中止时原样抛。
   */
  async onJoinEvent(joinId: string, handler: (event: RemoteJoinEvent) => void, signal: AbortSignal): Promise<void> {
    try {
      await rustStream<RemoteJoinEvent>("ftaiRemoteControl.watchJoin", { joinId }, handler, signal);
    } catch (error) {
      throw joinError(error);
    }
  },

  /** 撤掉一台设备：若当前连着则先通知被控端同步解除配对，再断开并移除侧栏里的会话与项目。写不进偏好时抛错，设备留着。 */
  async remove(serverId: string): Promise<void> {
    await load();
    const removed = await commit((current) =>
      current.some((entry) => entry.serverId === serverId) ? current.filter((entry) => entry.serverId !== serverId) : undefined
    );
    if (!removed) return;
    await links.get(serverId)?.unpair();
    disconnect(serverId);
    // 共享给它的本机能力一并收回：设备不在列表里之后用户看不到、也改不了这份授权
    await rustRequest("ftaiRemoteControl.forgetPeer", { serverId }).catch((error: unknown) => {
      logger.warn("failed to forget what was shared with a removed device", error);
    });
    await rustRequest("ftaiRemoteControl.forgetHostKey", { serverId }).catch((error: unknown) => {
      logger.warn("failed to forget the identity of a removed device", error);
    });
    publish();
  },

  /**
   * 管理端的远程开关判这个账号能不能用远程控制。不能用时全部断开、不再列出，
   * 订阅随之停掉、它们的会话与项目从侧栏消失；能用时连回加过的设备。
   */
  setAvailable(value: boolean): void {
    if (available === value) return;
    available = value;
    if (value) connectSaved();
    else for (const serverId of [...links.keys()]) disconnect(serverId);
    publish();
  },

  /** 立即重连（停下的与正在退避的都是）；等配对的重新发起，换新的验证码。 */
  retry(serverId: string): void {
    links.get(serverId)?.retry();
  },

  /** 用户确认了这台设备的身份，接着连；没停在身份核对上时什么也不做。记不下时抛错，设备仍停着。 */
  async verify(serverId: string): Promise<void> {
    await links.get(serverId)?.verify();
  },

  /** 停在这个错误码上的设备都重连：它对应的条件解除了（例如这台电脑登录了，`signed-out`）。 */
  resume(code: string): void {
    for (const link of links.values()) link.resume(code);
  },
};
