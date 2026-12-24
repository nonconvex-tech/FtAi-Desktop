/**
 * 插件管理（契约见 plugin-manager.service.ts）：Rust 宿主协议的 `tsPlugins.*`（宿主侧 apps/rust-host/crates/plugin-host/src/packages.rs）。
 * 一个列表拆成「功能与插件」页的两组：第三方插件一组，带显示信息的一方插件一组。只做 IO 与结果翻译。
 */
import { PluginManagerError, type FeaturePlugin, type ManagedPlugin, type PluginManagerErrorCode, type PluginManagerService } from "@/services/plugin-manager.service";
import type { BatchInstallResult, PluginMarket, PluginRegistry, PublishedPlugin } from "@/types/host/plugin-market";
import type { PluginStorage } from "@/types/host/plugin-storage";
import { RustHostError, rustRequest, rustWatch } from "./rust-client";

/** `tsPlugins.list` 的一项。 */
export interface TsPluginItem {
  name: string;
  /** 装在插件目录里的插件的版本；随应用分发的没有。 */
  version: string | null;
  firstParty: boolean;
  enabled: boolean;
  /** 再核对没通过或加载失败：稳定的错误码与给日志看的说明；`service_unavailable` 带缺的服务名。 */
  failure: { code: string; message: string; service?: string; rows?: string[] } | null;
  /** 包里 `locale/*.json` 的显示信息，按小写的语言 id；包里没有时不给。 */
  title?: Record<string, string>;
  description?: Record<string, string>;
  /** 包里 `meta.data`：插件说明自己的数据是什么。 */
  dataLabel?: Record<string, string>;
  /** 包里 `meta.enableNotice`：打开前要用户确认的几条说明。 */
  enableNotice?: Record<string, string[]>;
  /** 包里 `meta.disableNotice`：停用确认框的正文；有它的功能用红色「停用」按钮。 */
  disableNotice?: Record<string, string>;
  /** 插件声明的能力；契约早于 2.3.0、不用声明的不给。 */
  capabilities?: string[];
  /** 开发中的插件（宿主侧 apps/rust-host/crates/plugin-host/src/dev.rs）。 */
  dev?: boolean;
}

/** 安装被拒、常见安装故障与删不掉插件数据的错误码；涉及的包在错误的 `details.packages` 里。 */
const REJECTIONS: Readonly<Record<string, Exclude<PluginManagerErrorCode, "operationFailed">>> = {
  package_not_allowed: "notAllowed",
  plugin_unsupported: "unsupportedPlugin",
  plugin_incompatible: "incompatiblePlugin",
  plugin_client_unavailable: "clientUnavailable",
  plugin_capabilities_invalid: "capabilitiesInvalid",
  installed_plugin_unavailable: "installedUnavailable",
  reserved_plugin_name: "reservedName",
  integrity_mismatch: "integrityMismatch",
  market_unavailable: "marketUnavailable",
  readme_unavailable: "readmeUnavailable",
  plugin_files_in_use: "filesInUse",
  package_not_found: "packageNotFound",
  version_not_found: "versionNotFound",
  dependency_unavailable: "dependencyUnavailable",
  release_cooldown: "releaseCooldown",
  build_script_blocked: "buildScriptBlocked",
  registry_unreachable: "registryUnreachable",
  registry_auth_required: "registryAuthRequired",
  tarball_corrupted: "tarballCorrupted",
  disk_full: "diskFull",
  install_files_in_use: "installFilesInUse",
  inspect_failed: "inspectFailed",
};

/** 插件契约核对不过的几类错误（安装门禁与启动再核对同一套），在列表页归并成 `contractIssue`；错误码只在 REJECTIONS 登记一次。 */
const CONTRACT_ISSUES: Readonly<Partial<Record<PluginManagerErrorCode, NonNullable<ManagedPlugin["contractIssue"]>>>> = {
  unsupportedPlugin: "unsupported",
  capabilitiesInvalid: "unsupported",
  incompatiblePlugin: "incompatible",
  clientUnavailable: "clientUnavailable",
  reservedName: "reservedName",
};

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 加载失败的诊断在设置页最多显示的字数（产品约束）。 */
const DETAIL_LIMIT = 200;

/** 诊断的第一行：插件抛出的报错常带多行调用栈，设置页只放得下一句。 */
function firstLine(message: string): string | undefined {
  const line = message.split("\n").map((part) => part.trim()).find((part) => part !== "");
  if (line === undefined) return undefined;
  return line.length > DETAIL_LIMIT ? `${line.slice(0, DETAIL_LIMIT - 1)}…` : line;
}

/** 「功能与插件」页第三方插件组的一项；一方插件不归它管。 */
export function toManagedPlugin(item: TsPluginItem): ManagedPlugin | null {
  if (item.firstParty) return null;
  const rejection = item.failure === null ? undefined : REJECTIONS[item.failure.code];
  const contractIssue = (rejection === undefined ? undefined : CONTRACT_ISSUES[rejection]) ?? null;
  const problem = contractIssue === null ? item.failure : null;
  // 缺服务时界面按服务名翻译；其余加载失败没有可翻译的参数，附上诊断原文，作者与用户才看得出原因
  const missingService = problem?.code === "service_unavailable" ? problem.service : undefined;
  const problemDetail = problem !== null && missingService === undefined ? firstLine(problem.message) : undefined;
  return {
    name: item.name,
    title: item.title ?? null,
    version: item.version,
    description: item.description ?? null,
    dataLabel: item.dataLabel ?? null,
    enabled: item.enabled,
    problem: problem?.code ?? null,
    ...(missingService === undefined ? {} : { missingService }),
    ...(problemDetail === undefined ? {} : { problemDetail }),
    contractIssue,
    ...(contractIssue === "clientUnavailable" ? { rows: strings(item.failure?.rows) } : {}),
    capabilities: item.capabilities ?? null,
    ...(item.dev ? { dev: true } : {}),
  };
}

/** 「功能与插件」页一方功能组的一项：一方插件里带显示信息的才是功能插件，只做基础设施的不列出。 */
export function toFeaturePlugin(item: TsPluginItem): FeaturePlugin | null {
  if (!item.firstParty || item.title === undefined) return null;
  return { name: item.name, title: item.title, description: item.description ?? null, enableNotice: item.enableNotice ?? null, disableNotice: item.disableNotice ?? null, enabled: item.enabled };
}

/** 宿主的失败换成插件页的：已知错误按错误码带出结构化参数，未知错误截断首行并保留原始诊断供「技术详情」查看。 */
export function pluginManagerError(error: unknown): PluginManagerError {
  if (!(error instanceof RustHostError)) {
    const raw = error instanceof Error ? error.message : String(error);
    return new PluginManagerError("operationFailed", firstLine(raw) ?? raw, [], { rawDetail: raw });
  }
  const rejection = REJECTIONS[error.code];
  if (rejection !== undefined) {
    const details = error.details as { packages?: unknown; rows?: unknown; latest?: unknown } | undefined;
    const latest = typeof details?.latest === "string" && details.latest ? details.latest : undefined;
    const rawDetail = error.message.trim() ? `${error.code}: ${error.message}` : undefined;
    return new PluginManagerError(
      rejection,
      strings(details?.packages).join(", "),
      rejection === "clientUnavailable" ? strings(details?.rows) : [],
      { latest, rawDetail },
    );
  }
  const full = `${error.code}: ${error.message}`;
  return new PluginManagerError("operationFailed", firstLine(full) ?? full, [], { rawDetail: full });
}

async function request<T>(method: string, params: unknown = null): Promise<T> {
  try {
    return await rustRequest<T>(method, params);
  } catch (error) {
    throw pluginManagerError(error);
  }
}

/** unknown_plugin 时读列表确认是否因应用缺客户端所需的行；列表也不可用时返回 undefined，保留原始操作错误。 */
async function clientUnavailableOf(name: string): Promise<PluginManagerError | undefined> {
  try {
    const item = (await rustRequest<TsPluginItem[]>("tsPlugins.list")).find((plugin) => plugin.name === name);
    if (item?.failure?.code !== "plugin_client_unavailable") return undefined;
    return new PluginManagerError("clientUnavailable", item.version ? `${item.name}@${item.version}` : item.name, strings(item.failure.rows));
  } catch {
    return undefined;
  }
}

export const pluginManagerServiceRust: PluginManagerService = {
  async listPlugins() {
    return (await request<TsPluginItem[]>("tsPlugins.list")).flatMap((item) => toManagedPlugin(item) ?? []);
  },

  async installPlugin(spec) {
    await request("tsPlugins.install", { spec });
  },

  async installFromMarket(name, version, integrity) {
    await request("tsPlugins.install", { spec: `${name}@${version}`, integrity });
  },

  async installBatchFromMarket(items) {
    const result = await request<BatchInstallResult>("tsPlugins.installBatch", { items });
    // 每项的失败与单个安装同一套错误码与参数，按同一张表翻译
    return {
      succeeded: result.succeeded,
      failed: result.failed.map(({ name, code, message, packages, rows, latest }) => ({
        name,
        error: pluginManagerError(new RustHostError(code, message, { packages, rows, latest })),
      })),
    };
  },

  market(refresh = false) {
    return request<PluginMarket>("tsPlugins.market", { refresh });
  },

  marketReadme(name, version) {
    return request<string>("tsPlugins.marketReadme", { package: name, version });
  },

  inspect(name, version) {
    return request<PublishedPlugin>("tsPlugins.inspect", { name, ...(version === undefined ? {} : { version }) });
  },

  installedReadme(name) {
    return request<string | null>("tsPlugins.installedReadme", { name });
  },

  registry() {
    return request<PluginRegistry>("tsPlugins.registry");
  },

  setRegistry(registry) {
    return request<PluginRegistry>("tsPlugins.setRegistry", { registry });
  },

  async setPluginEnabled(name, enabled) {
    try {
      await rustRequest("tsPlugins.setEnabled", { name, enabled });
    } catch (error) {
      // 整包不兼容时不在运行清单中，开关只会返回 unknown_plugin；再读列表取结构化原因，不能把它误报成普通操作失败。
      const missing = error instanceof RustHostError && error.code === "unknown_plugin" ? await clientUnavailableOf(name) : undefined;
      throw missing ?? pluginManagerError(error);
    }
  },

  async removePlugin(name, options) {
    const { leftBehind } = await request<{ leftBehind: boolean }>("tsPlugins.uninstall", { name, removeData: options?.removeData === true });
    return { leftBehind };
  },

  pluginStorage(name) {
    return request<PluginStorage[]>("tsPlugins.storage", name === undefined ? {} : { name });
  },

  async removePluginData(name) {
    await request("tsPlugins.removeData", { name });
  },

  async listFeaturePlugins() {
    return (await request<TsPluginItem[]>("tsPlugins.list")).flatMap((item) => toFeaturePlugin(item) ?? []);
  },

  async setFeaturePluginEnabled(name, enabled) {
    await request("tsPlugins.setEnabled", { name, enabled });
  },

  onListChanged(handler) {
    // 宿主每次订阅先推一次当前的修订号，之后每变一次推一次；两路都只当作「该重读了」的信号
    const stops = [
      rustWatch<number>("tsPlugins.watchSwitches", null, () => handler()),
      rustWatch<number>("tsPlugins.watchList", null, () => handler()),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  },
};
