/**
 * 渲染进程 ↔ Electron 主进程的 IPC 契约原语。
 *
 * 每个通道只在 packages/shared/ipc/<域>.ts 里声明一次：通道名 + 请求/响应（或事件载荷）类型。
 * 主进程用 `handle`/`emit` 实现，渲染进程用 `call`/`callResult`/`subscribe` 调用，两端都从
 * 同一个契约对象推导类型，改名或改形状会在编译期同时暴露两边。
 *
 * 契约对象运行时只携带通道名：preload 据此生成白名单；类型参数挂在永不赋值的可选字段上。
 * 契约文件只允许 `import type` 和 define* 调用，避免 preload 打包时拖进业务代码。
 */

/** 渲染进程发起、主进程应答的一次请求。`Req = void` 表示无载荷。 */
export interface InvokeContract<Req, Res> {
  readonly kind: "invoke";
  readonly channel: string;
  /** 仅供类型推导，运行时恒为 undefined。 */
  readonly types?: { readonly req: Req; readonly res: Res };
}

/** 主进程推给渲染进程的单向事件。 */
export interface EventContract<Payload> {
  readonly kind: "event";
  readonly channel: string;
  readonly types?: { readonly payload: Payload };
}

/**
 * 按 key 分通道的一族事件（如每个终端一条 `terminal:event:<id>`）：
 * 分通道是为了避免所有订阅者共享一条广播再逐条过滤。
 */
export interface EventFamilyContract<Payload> {
  readonly kind: "eventFamily";
  readonly prefix: string;
  readonly types?: { readonly payload: Payload };
  of(key: string): EventContract<Payload>;
}

export type IpcContract = InvokeContract<any, any> | EventContract<any> | EventFamilyContract<any>;

export function defineInvoke<Req = void, Res = void>(channel: string): InvokeContract<Req, Res> {
  return { kind: "invoke", channel };
}

export function defineEvent<Payload = void>(channel: string): EventContract<Payload> {
  return { kind: "event", channel };
}

export function defineEventFamily<Payload>(prefix: string): EventFamilyContract<Payload> {
  return {
    kind: "eventFamily",
    prefix,
    of: (key) => ({ kind: "event", channel: `${prefix}${key}` }),
  };
}

export type InvokeRequest<C> = C extends InvokeContract<infer Req, any> ? Req : never;
export type InvokeResponse<C> = C extends InvokeContract<any, infer Res> ? Res : never;
export type EventPayload<C> = C extends EventContract<infer P> ? P : never;

/** 无载荷的通道不接受参数；载荷含 undefined 的通道参数可省略。 */
export type InvokeArgs<Req> = [Req] extends [void] ? [] : undefined extends Req ? [payload?: Req] : [payload: Req];

/** 一个域的契约集合，形如 `{ dirList: defineInvoke(...), changed: defineEvent(...) }`。 */
export type IpcContractGroup = Readonly<Record<string, IpcContract>>;

export interface IpcChannelWhitelist {
  readonly invoke: ReadonlySet<string>;
  readonly event: ReadonlySet<string>;
  readonly eventPrefixes: readonly string[];
}

/**
 * 从全部契约收集通道白名单；同名通道重复登记直接抛错——两个契约共用一条通道
 * 意味着两份互不知情的类型描述同一份数据，迟早漂移。
 */
export function collectChannels(groups: readonly IpcContractGroup[]): IpcChannelWhitelist {
  const invoke = new Set<string>();
  const event = new Set<string>();
  const eventPrefixes: string[] = [];
  const claim = (set: Set<string>, channel: string) => {
    if (invoke.has(channel) || event.has(channel)) throw new Error(`IPC 通道重复登记：${channel}`);
    set.add(channel);
  };
  for (const group of groups) {
    for (const contract of Object.values(group)) {
      if (contract.kind === "invoke") claim(invoke, contract.channel);
      else if (contract.kind === "event") claim(event, contract.channel);
      else eventPrefixes.push(contract.prefix);
    }
  }
  return { invoke, event, eventPrefixes };
}

export function isAllowedEventChannel(whitelist: IpcChannelWhitelist, channel: string): boolean {
  return whitelist.event.has(channel) || whitelist.eventPrefixes.some((prefix) => channel.startsWith(prefix));
}
