/**
 * 本机网页服务列表的跨进程数据形状。
 *
 * 主进程的 `LocalServiceMonitor` 是唯一数据源：枚举端口、探测、维护快照并推送；
 * 渲染进程只订阅与展示。列表只含本应用（当前连着的 Rust 宿主）启动的进程，判定规则与产品约束见
 * `docs/features/browser-local-services.md`。与 `browser-visit.ts` 同理，实现文件不该被渲染进程 import。
 */

export type LocalServiceScheme = "http" | "https";

/** 一个已确认首页返回 HTML 的本机监听端口。 */
export interface LocalHttpService {
  /** 探测成功的回环地址：`127.0.0.1` 或 `::1` */
  host: string;
  port: number;
  pid: number;
  /** 操作系统报告的进程名，原样展示，不做任何推断 */
  processName: string;
  scheme: LocalServiceScheme;
  /** 进程启动时刻；列表按它倒序，刚起的服务在最上面。拿不到（无权限等）为 null，排最后 */
  startedAtMs: number | null;
}

export interface LocalServicesSnapshot {
  services: LocalHttpService[];
  /** 枚举端口的命令跑不起来时为 unavailable，此时 services 仍是上次成功的结果 */
  status: "ok" | "unavailable";
  /** 上次成功枚举的时刻；从未成功过为 null，渲染端据此区分「还没扫」和「扫了没有」 */
  scannedAtMs: number | null;
}

function hostPort(service: LocalHttpService): string {
  const host = service.host.includes(":") ? `[${service.host}]` : service.host;
  return `${host}:${service.port}`;
}

export function localServiceUrl(service: LocalHttpService): string {
  return `${service.scheme}://${hostPort(service)}/`;
}

/** 列表里只写 `127.0.0.1:端口`；仅当是 HTTPS 才带协议，否则点开会走错协议。 */
export function localServiceLabel(service: LocalHttpService): string {
  return service.scheme === "https" ? `https://${hostPort(service)}` : hostPort(service);
}
