/**
 * Rust 宿主上插件的 remote 命名空间。两种来源：
 *
 * - **TS 插件**挂在宿主上的（宿主协议的 `pluginRemote.*`，宿主侧见 apps/rust-host/crates/plugin-host/src/api.rs），随宿主
 *   推送的清单挂上、撤销，方法表变了就重新挂；
 * - **核心插件**里界面一半要用的（{@link CORE_NAMESPACES}）：核心插件的方法是平的 `<命名空间>.<方法>`，按名字收参数、失败时
 *   抛错。表里写明每个方法怎么把位置参数折成按名字的参数，失败折成结果信封，界面一半看到的调用签名与 0.12 相同。核心插件随
 *   宿主常在，宿主连上（第一份清单到了）就挂。
 *
 * 两种都以同样的形状给出：
 *
 * - 请求/应答方法兑现为 `RemoteResult`（`{ ok, value }` 或 `{ ok: false, error }`）；宿主连不上、命名空间已撤销这类宿主协议的
 *   失败同 0.12 一样折成失败，调用方不用另包 try。
 * - 流式方法返回可迭代的流：逐条给出值，失败时迭代抛 `RustHostError`；`dispose()` 或提前跳出循环即取消。不支持上行。
 * - 同 0.12，调用方可以在最后另给一个 `AbortSignal` 取消这次调用：它不发给宿主（TS 插件方法的 `signal` 由宿主代传），中止时
 *   请求/应答方法以 AbortError 拒绝，流随之取消。
 *
 * 插件的界面一半经 `ctx.inject(['remote.<命名空间>'])` 等它挂上（{@link provideRustPluginRemotes}，应用的入口激活时启动）；
 * 服务层不经插件上下文，用 {@link rustPluginRemote} 直接取。桥放在服务层而不另起一行：页面只有一条到 Rust 宿主的连接，在
 * 服务层手里。页面上已有同名命名空间时让给它，不重复挂。
 *
 * 命名空间挂在 `remote` 根服务下面（`@ftai/plugin-sdk/remote` 的 `ClientRemote`）：Cordis 按点分名把 `ctx.remote.<命名空间>`
 * 解析到 `remote.<命名空间>` 服务，根本身只提供 `$stream`（断开后自动重开的流）。页面上已有 `remote` 根时让给它，否则由桥提供。
 */
import { Service, type Context } from "cordis";
import type { ClientRemote, ReconnectingStream, ReconnectingStreamItem, ReconnectingStreamOptions } from "@ftai/plugin-sdk/remote";
import { RustHostError, pause, rustRequest, rustStream, rustWatch } from "./rust-client";

interface RemoteMethod {
  name: string;
  /** 流式方法。 */
  stream: boolean;
}

/** 宿主推送的一个 TS 插件命名空间（`pluginRemote.namespaces` 的一项）。 */
interface Namespace {
  namespace: string;
  methods: RemoteMethod[];
}

interface RemoteFailure {
  code: string;
  message: string;
  details?: unknown;
}

type RemoteResult = { ok: true; value: unknown } | { ok: false; error: RemoteFailure };

/** 宿主上一个流式方法的流。 */
export interface PluginRemoteStream extends AsyncIterable<unknown> {
  /** 取消：通知宿主，迭代随之安静地结束。 */
  dispose(): void;
}

/** 核心插件的一个方法：位置参数怎么折成宿主协议按名字的参数，是否流式。 */
interface CoreMethod {
  stream: boolean;
  params: (...args: never[]) => unknown;
}

const call = <A extends unknown[]>(params: (...args: A) => unknown): CoreMethod => ({ stream: false, params: params as CoreMethod["params"] });
const stream = <A extends unknown[]>(params: (...args: A) => unknown): CoreMethod => ({ stream: true, params: params as CoreMethod["params"] });

/** 界面一半要用的一个核心插件命名空间。 */
interface CoreNamespace {
  /** 宿主协议上的命名空间（方法是 `<protocol>.<方法名>`）；与挂出的名字相同时省略。 */
  protocol?: string;
  methods: Record<string, CoreMethod>;
}

/**
 * 界面一半要用的核心插件命名空间，键是挂出的名字（`remote.<键>`）。参数函数收 0.12 的位置参数（不含末尾的取消信号），给出宿主
 * 协议按名字的参数；没有参数的给 null。随模块切过来逐个加上。
 */
const CORE_NAMESPACES: Record<string, CoreNamespace> = {
  // 系统公告（apps/rust-host/plugins/announcement）
  ftaiAnnouncement: {
    methods: {
      active: call(() => null),
      receipt: call((id: string, action: string) => ({ id, action })),
    },
  },
  // 用户终端（apps/rust-host/plugins/terminal-controller）：都按会话 id 归属，宿主不打开会话。不挂成 0.12 的 `remote.terminal`：
  // 0.12 的 `api-remotes` 是固定的一组命名空间，不论 0.12 的终端停没停用都占着这个名字
  ftaiTerminal: {
    protocol: "terminal",
    methods: {
      environment: call((sessionId: string) => ({ sessionId })),
      shells: call((sessionId: string) => ({ sessionId })),
      list: call((sessionId: string) => ({ sessionId })),
      create: call((sessionId: string, request: object) => ({ sessionId, ...request })),
      retain: stream((sessionId: string, id: string) => ({ sessionId, id })),
      follow: stream((sessionId: string, id: string, attachmentId: string) => ({ sessionId, id, attachmentId })),
      write: call((sessionId: string, id: string, attachmentId: string, data: string) => ({ sessionId, id, attachmentId, data })),
      resize: call((sessionId: string, id: string, attachmentId: string, cols: number, rows: number) => ({ sessionId, id, attachmentId, cols, rows })),
      rename: call((sessionId: string, id: string, title: string) => ({ sessionId, id, title })),
      close: call((sessionId: string, id: string) => ({ sessionId, id })),
    },
  },
  // 远程控制（apps/rust-host/plugins/remote-control）：`watch` 先推一份状态，之后每次变化推一份
  ftaiRemoteControl: {
    methods: {
      watch: stream(() => null),
      // 本机开关与配对方式（`required` 或 `none`）
      turnOn: call((pairing: string) => ({ pairing })),
      turnOff: call(() => null),
      setPairing: call((pairing: string) => ({ pairing })),
      setPermissionMode: call((mode: string) => ({ mode })),
      refreshAccess: call(() => null),
      entryCode: call(() => null),
      // 共享本机能力：流先推一份现状（能力、各设备的授权与最近的调用），之后每次变化推一份
      watchPeerTools: stream(() => null),
      setPeerShare: call((serverId: string, capabilityId: string, enabled: boolean) => ({ serverId, capabilityId, enabled })),
      // code 为 null 表示拒绝；验证码由宿主比对
      respondPairing: call((requestId: string, code: string | null) => ({ requestId, code })),
      revokeDevice: call((deviceId: string) => ({ deviceId })),
      disconnectConnection: call((connectionId: number) => ({ connectionId })),
    },
  },
  // 电脑操控（apps/rust-host/plugins/computer-use）：设置页查三项系统权限、申请一项、读与移除
  // 「始终允许的应用」；对话「来源」卡片列出、撤销本对话授权；托盘菜单里的「电脑操控」跟随占用、停止操控。审批卡选定授权范围之后的记账
  // 由 `chat.service.rust.ts` 直接发协议（同一个命名空间），不经过这里。
  ftaiComputerUse: {
    methods: {
      listAppPermissions: call(() => null),
      // 下面三个方法在界面一半按 SDK 的对象风格调用（插件 `runtime.ts` 的 `{ bundleId }` / `{ kind }`），
      // 参数本身就是协议载荷，原样转发；若照位置参数解包，宿主收到的是 `{ bundleId: { bundleId } }`
      // 这样的双层对象，反序列化失败。
      revokeAppPermission: call((params: { bundleId: string }) => params),
      systemPermissions: call(() => null),
      requestPermission: call((params: { kind: string }) => params),
      // 对话「来源」卡片里的本对话授权：同样按对象传参，原样转发。流先推当前列表；之后本对话的授权、撤销或
      // 「始终允许」名单变化时宿主重算，列表变了才推。
      watchSessionGrants: stream((params: { sessionId: string }) => params),
      revokeSessionGrant: call((params: { sessionId: string; bundleId: string }) => params),
      // 画中画：这个会话的卡片、一个窗口的画面（第一条解码配置，之后每条一帧）、点画面切前台，同样按对象传参、
      // 原样转发；中止调用方给的 signal 即取消订阅，宿主随之断开小程序的取流。
      views: stream((params: { sessionId: string }) => params),
      frames: stream((params: { sessionId: string; windowId: number; maxEdge: number; fps: number }) => params),
      focusWindow: call((params: { sessionId: string; windowId: number }) => params),
      // 「在屏幕上显示操控光标」开关：读不带参数（按 null 发），写按对象传。
      cursorSetting: call(() => null),
      setCursorSetting: call((params: { showCursor: boolean }) => params),
      // 托盘：占用不带参数（按 null 发），先推当前状态、之后变化时推；停止按对象传、原样转发。
      busy: stream(() => null),
      stop: call((params: { sessionId: string }) => params),
    },
  },
};

/** 一个命名空间的方法表：名字到调用函数（同 0.12 命名空间服务的成员）。 */
type Methods = Record<string, (...args: unknown[]) => unknown>;

/**
 * 摘下调用方另给的取消信号（最后一个参数，可以是 undefined：调用方常把可选的信号原样传下来）。末尾的 undefined 一并去掉，
 * 不当作参数发给宿主（JSON 里会变成 null）；可选参数省略与给 undefined 本来就一样。
 */
function splitSignal(given: unknown[]): { args: unknown[]; signal: AbortSignal | undefined } {
  const args = [...given];
  const last = args[args.length - 1];
  const signal = last instanceof AbortSignal ? last : undefined;
  if (signal !== undefined) args.pop();
  while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
  return { args, signal };
}

function failureOf(error: unknown): RemoteResult {
  const failure = error instanceof RustHostError ? error : new RustHostError("unavailable", String(error));
  return { ok: false, error: { code: failure.code, message: failure.message, details: failure.details ?? {} } };
}

/** 失败一律带 `details`（宿主没给时为空对象），同 `@ftai/plugin-sdk/remote` 的 `RemoteFailure`：调用方按错误码分支后直接读字段。 */
function withDetails(result: RemoteResult): RemoteResult {
  return result.ok || result.error.details !== undefined ? result : { ok: false, error: { ...result.error, details: {} } };
}

/** 请求/应答方法：`invoke` 给出结果信封；宿主协议的失败折成失败，调用方自己取消的照样拒绝（同 0.12）。 */
async function settle(invoke: (signal: AbortSignal | undefined) => Promise<RemoteResult>, signal: AbortSignal | undefined): Promise<RemoteResult> {
  try {
    return await invoke(signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return failureOf(error);
  }
}

/** 流式方法：`start` 开始订阅、把每一条交给 `onItem`。 */
function openStream(
  start: (onItem: (item: RemoteResult) => void, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal | undefined,
): PluginRemoteStream {
  const controller = new AbortController();
  if (signal?.aborted === true) controller.abort();
  else signal?.addEventListener("abort", () => { controller.abort(); }, { once: true });
  const items: RemoteResult[] = [];
  let done = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  void start((item) => {
    items.push(item);
    wake?.();
  }, controller.signal).then(
    () => { done = true; },
    (error: unknown) => {
      failure = error;
      done = true;
    },
  ).finally(() => wake?.());

  async function* iterate(): AsyncGenerator<unknown> {
    try {
      for (;;) {
        const item = items.shift();
        if (item !== undefined) {
          if (!item.ok) throw new RustHostError(item.error.code, item.error.message, item.error.details ?? {});
          yield item.value;
          continue;
        }
        if (done) {
          // 自己取消的不算失败
          if (failure !== undefined && !controller.signal.aborted) throw failure;
          return;
        }
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    } finally {
      controller.abort();
    }
  }

  return { [Symbol.asyncIterator]: iterate, dispose: () => { controller.abort(); } };
}

/** TS 插件命名空间的方法表：经 `pluginRemote.call` / `pluginRemote.stream` 原样传位置参数，宿主答复的就是结果信封。 */
function pluginMethods({ namespace, methods }: Namespace): Methods {
  return Object.fromEntries(methods.map(({ name: method, stream: streaming }) => [method, (...given: unknown[]) => {
    const { args, signal } = splitSignal(given);
    const params = { namespace, method, args };
    return streaming
      ? openStream((onItem, aborted) => rustStream<RemoteResult>("pluginRemote.stream", params, onItem, aborted), signal)
      : settle(async (aborted) => withDetails(await rustRequest<RemoteResult>("pluginRemote.call", params, aborted)), signal);
  }]));
}

/** 核心插件命名空间的方法表：按表折参数，直接调 `<命名空间>.<方法>`，把值包成结果信封。 */
function coreMethods(namespace: string, table: Record<string, CoreMethod>): Methods {
  return Object.fromEntries(Object.entries(table).map(([method, { stream: streaming, params }]) => [method, (...given: unknown[]) => {
    const { args, signal } = splitSignal(given);
    const name = `${namespace}.${method}`;
    const named = (params as (...args: unknown[]) => unknown)(...args);
    return streaming
      ? openStream((onItem, aborted) => rustStream(name, named, (value) => { onItem({ ok: true, value }); }, aborted), signal)
      : settle(async (aborted) => ({ ok: true, value: await rustRequest(name, named, aborted) }), signal);
  }]));
}

/** 宿主上现有的命名空间：TS 插件推来的加上核心插件的，键是方法表的签名（变了就重新挂）。 */
interface Listed {
  methods: Methods;
  signature: string;
}

/** 核心插件的命名空间是编译期固定的表，只建一次；每次宿主推清单时只重建 TS 插件的。 */
const CORE_LISTED: ReadonlyMap<string, Listed> = new Map(Object.entries(CORE_NAMESPACES).map(([namespace, { protocol = namespace, methods }]) => [
  namespace,
  { methods: coreMethods(protocol, methods), signature: `core:${Object.keys(methods).join(",")}` },
]));

function listing(namespaces: Namespace[]): Map<string, Listed> {
  const listed = new Map(CORE_LISTED);
  for (const namespace of namespaces) {
    listed.set(namespace.namespace, { methods: pluginMethods(namespace), signature: JSON.stringify(namespace.methods) });
  }
  return listed;
}

/** 命名空间清单：全页一份对 `pluginRemote.namespaces` 的订阅，桥与服务层共用，没有跟随者时停掉。 */
const directory = {
  current: undefined as Map<string, Listed> | undefined,
  followers: new Set<(listed: Map<string, Listed>) => void>(),
  stop: undefined as (() => void) | undefined,
};

function follow(onListed: (listed: Map<string, Listed>) => void): () => void {
  directory.followers.add(onListed);
  if (directory.current !== undefined) onListed(directory.current);
  directory.stop ??= rustWatch<Namespace[]>("pluginRemote.namespaces", null, (namespaces) => {
    directory.current = listing(namespaces);
    for (const each of directory.followers) each(directory.current);
  });
  return () => {
    directory.followers.delete(onListed);
    if (directory.followers.size > 0) return;
    directory.stop?.();
    directory.stop = undefined;
    directory.current = undefined;
  };
}

/**
 * 服务层取一个命名空间的方法表：宿主上还没有时等它出现（同 0.12 的 `remoteBinding`）。
 * 每次调用前取一次：插件停用、重启后拿到的是当前的那一份。
 * @param namespace - 命名空间名。
 */
export function rustPluginRemote<T>(namespace: string): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    let stop: (() => void) | undefined;
    stop = follow((listed) => {
      const found = listed.get(namespace);
      if (found === undefined || done) return;
      done = true;
      resolve(found.methods as T);
      stop?.();
    });
    // 已有的清单在 follow 里同步交给了回调，那时 stop 还没赋值
    if (done) stop();
  });
}

const REOPEN_BASE_MS = 500;
const REOPEN_MAX_MS = 10_000;

/** 连接断开（宿主重启、页面与宿主之间的连接中断）：流要重开，不是这个流自己的失败。 */
function isDisconnected(error: unknown): boolean {
  return error instanceof RustHostError && error.code === "disconnected";
}

/**
 * `ctx.remote.$stream`（同 0.12 网关的 `$stream`）：每次打开从头给；连接断开时按退避重开，`accept()` 把退避清零；
 * 这一次自己正常结束时抛出 `ended(accepted)` 给的错误（给的是连接断开时同样重开），其余失败原样抛出、不再重开。
 * 宿主的连接用到时才连，没有「连上了」的通知，所以断开期间一直按退避重试（最长 10 秒一次），直到 `dispose()`。
 */
function reconnectingStream<Item>(options: ReconnectingStreamOptions<Item>): ReconnectingStream<Item> {
  const lifetime = new AbortController();
  let iterator: AsyncGenerator<ReconnectingStreamItem<Item>> | undefined;
  let closing: Promise<void> | undefined;

  async function* read(): AsyncGenerator<ReconnectingStreamItem<Item>> {
    let delay = REOPEN_BASE_MS;
    while (!lifetime.signal.aborted) {
      const once = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, once.signal]);
      let accepted = false;
      try {
        for await (const value of options.open(signal)) {
          if (lifetime.signal.aborted) return;
          yield {
            value,
            accept: () => {
              if (once.signal.aborted) return;
              accepted = true;
              delay = REOPEN_BASE_MS;
            },
          };
        }
        if (lifetime.signal.aborted) return;
        throw options.ended(accepted);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (!isDisconnected(error)) throw error;
      } finally {
        once.abort();
      }
      await pause(delay, lifetime.signal);
      delay = Math.min(delay * 2, REOPEN_MAX_MS);
    }
  }

  return {
    [Symbol.asyncIterator]() {
      if (iterator !== undefined) throw new Error(`${options.name} already has a consumer`);
      iterator = read();
      return iterator;
    },
    dispose() {
      if (closing !== undefined) return closing;
      lifetime.abort();
      // 迭代在等下一条时，中止让这一次安静地结束，return 排在它之后兑现
      closing = iterator === undefined ? Promise.resolve() : iterator.return(undefined).then(() => undefined, () => undefined);
      return closing;
    },
  };
}

/** `remote` 根：命名空间是它下面的子服务，自己只有 `$stream`。 */
class PluginRemoteRoot extends Service implements Pick<ClientRemote, "$stream"> {
  constructor(ctx: Context) {
    super(ctx, "remote");
  }

  $stream<Item>(options: ReconnectingStreamOptions<Item>): ReconnectingStream<Item> {
    return reconnectingStream(options);
  }
}

/** 一个命名空间：方法按名字挂在服务上（同 0.12 的命名空间服务）。 */
class PluginRemoteNamespace extends Service {
  constructor(ctx: Context, namespace: string, methods: Methods) {
    super(ctx, `remote.${namespace}`);
    for (const [name, invoke] of Object.entries(methods)) {
      // 与服务自己的成员撞名的方法挂不上（同 0.12），跳过它，其余方法照常可用
      if (name in this) {
        console.warn(`[RustHost] remote method ${namespace}.${name} conflicts with its namespace service`);
        continue;
      }
      // 可配置：Cordis 经代理取服务成员时会换成绑定后的函数，不可配置的只读属性不允许这样做
      Object.defineProperty(this, name, { configurable: true, enumerable: true, value: invoke });
    }
  }
}

/** 订阅只在对应的一方界面插件存活期间挂载。方法集合固定，不能将任意宿主方法转成插件接口。 */
export function provideSubscriptionRemote(ctx: Context, provider: string): void {
  if (!/^[a-z][a-z0-9-]*$/.test(provider) || ctx.get(`remote.${provider}`) !== undefined) {
    throw new Error("Invalid or duplicate subscription provider");
  }
  const methods = coreMethods(`subscription.${provider}`, {
    status: call(() => null),
    watch: stream(() => null),
    signIn: call((params: { id: string | null }) => params),
    cancel: call(() => null),
    refresh: call(() => null),
    switchAccount: call((params: { id: string }) => params),
    signOut: call((params: { id: string }) => params),
  });
  new PluginRemoteNamespace(ctx, provider, methods);
}

/**
 * 在客户端插件的上下文上提供 `remote` 根（页面上还没有时），并跟随宿主上的命名空间挂成 `remote.<命名空间>` 服务，随上下文撤销。
 * @param ctx - 客户端插件的上下文。
 */
export function provideRustPluginRemotes(ctx: Context): void {
  ctx.effect(() => {
    // 页面上已有别处提供的 `remote` 根时让给它，只在没有时自己提供
    const root = ctx.get("remote") === undefined
      ? ctx.plugin({ name: "remote", apply: (child: Context) => { new PluginRemoteRoot(child); } })
      : undefined;
    const mounted = new Map<string, { signature: string; dispose: () => unknown }>();
    // 逐次对齐：撤销完旧的再挂同名的新方法表
    let queue = Promise.resolve();
    const reconcile = async (listed: Map<string, Listed>): Promise<void> => {
      for (const [name, entry] of mounted) {
        if (listed.get(name)?.signature === entry.signature) continue;
        mounted.delete(name);
        await entry.dispose();
      }
      for (const [namespace, { methods, signature }] of listed) {
        if (mounted.has(namespace)) continue;
        const key = `remote.${namespace}`;
        if (ctx.get(key) !== undefined) {
          console.warn(`[RustHost] ${key} is already provided on this page; the Rust host's one is not mounted`);
          continue;
        }
        const fiber = ctx.plugin({ name: key, apply: (child: Context) => { new PluginRemoteNamespace(child, namespace, methods); } });
        mounted.set(namespace, { signature, dispose: () => fiber.dispose() });
      }
    };
    const stop = follow((listed) => {
      queue = queue.then(() => reconcile(listed)).catch((error: unknown) => {
        console.error("[RustHost] mounting plugin remotes failed:", error);
      });
    });
    return () => {
      stop();
      for (const entry of mounted.values()) void entry.dispose();
      mounted.clear();
      void root?.dispose();
    };
  }, "rust host plugin remotes");
}
