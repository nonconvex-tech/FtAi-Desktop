/**
 * 能力包：列表、开关与安装卸载都在 Rust 宿主的核心插件 packs 上（apps/rust-host/plugins/packs），能力包装在 `$FTAI_HOME/plugins/cache`，
 * 开关在 `FTAI_HOST_HOME/packs.json`。界面只镜像宿主的列表：能力包装卸、升级或开关变了，宿主经 `watch` 推一次，
 * 订阅方重新读列表。能力包里的 Skill 与 MCP 服务器分别在 Skill、MCP 的列表里（按 `pack` 归属），开关也在那边。
 * 与「插件」（npm 代码包，plugin-manager.service.ts）是两个概念。
 */
import type { PackEntry, PackInstallOptions, PackInstallResult, PackInstallSource } from "@/types/host/packs";
import type { AsyncControlOptions } from "@/lib/async-control";
import { ftaiPacks } from "./rust/packs.rust";
import { RustHostError } from "./rust/rust-client";

export type {
  InstalledPackScope,
  PackApp,
  PackEntry,
  PackError,
  PackHook,
  PackInstallOrigin,
  PackInstallResult,
  PackInstallSource,
  PackMarket,
  PackMarketCapabilities,
  PackMarketCategory,
  PackMarketEntry,
  PackMarketSource,
  PackMarketStatus,
  PackMarketVersion,
} from "@/types/host/packs";

/**
 * 宿主拒绝的原因（稳定的错误码，界面翻译）：
 * - 安装：`sourceInvalid`（来源不合规或取不到，`detail` 是技术说明，只记日志）、`sourceNotDirectory`、`sourceTooLarge`、
 *   `sourceUnreadable`、`manifestMissing`、`multiplePacks`、`manifestInvalid`（`detail` 原样显示）、`builtinReserved`、
 *   `marketReserved`、`manualConflict`、`integrityMismatch`、`notInMarket`、`marketUnavailable`、`preinstallBlocked`、
 *   `notFound`、`updateMismatch`、`writeFailed`；
 * - 卸载：`builtinReserved`、`notFound`、`writeFailed`；
 * - 列表与开关：`stateUnreadable`（`packs.json` 读不了，`detail` 原样显示）、`writeFailed`；
 * - `failed`：其余失败（连接断开等），`detail` 是说明。
 */
export type PackErrorCode =
  | "sourceInvalid"
  | "sourceNotDirectory"
  | "sourceTooLarge"
  | "sourceUnreadable"
  | "manifestMissing"
  | "multiplePacks"
  | "manifestInvalid"
  | "builtinReserved"
  | "marketReserved"
  | "manualConflict"
  | "integrityMismatch"
  | "notInMarket"
  | "marketUnavailable"
  | "preinstallBlocked"
  | "notFound"
  | "updateMismatch"
  | "writeFailed"
  | "stateUnreadable"
  | "failed";

export class PackServiceError extends Error {
  constructor(readonly code: PackErrorCode, readonly detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PackServiceError";
  }
}

// 错误码与 details 的键；认不出的码落到 `failed`
const CODES: Record<string, PackErrorCode> = {
  "ftai-install/source-invalid": "sourceInvalid",
  "ftai-packs/source-not-directory": "sourceNotDirectory",
  "ftai-packs/source-too-large": "sourceTooLarge",
  "ftai-packs/source-unreadable": "sourceUnreadable",
  "ftai-packs/manifest-missing": "manifestMissing",
  "ftai-packs/multiple-packs": "multiplePacks",
  "ftai-packs/manifest-invalid": "manifestInvalid",
  "ftai-packs/builtin-reserved": "builtinReserved",
  "ftai-packs/market-reserved": "marketReserved",
  "ftai-packs/manual-conflict": "manualConflict",
  "ftai-packs/integrity-mismatch": "integrityMismatch",
  "ftai-packs/not-in-market": "notInMarket",
  "ftai-packs/market-unavailable": "marketUnavailable",
  "ftai-packs/preinstall-blocked": "preinstallBlocked",
  "ftai-packs/not-found": "notFound",
  "ftai-packs/update-mismatch": "updateMismatch",
  "ftai-packs/write-failed": "writeFailed",
  "ftai-packs/state-unreadable": "stateUnreadable",
};

/** 宿主的失败翻成 {@link PackServiceError}：优先取 `details.reason` / `name` / `message`，没有时用宿主的说明。 */
function fail(code: string, message: string, details: unknown): never {
  const record = details as { reason?: unknown; name?: unknown; message?: unknown } | undefined;
  const detail =
    typeof record?.reason === "string"
      ? record.reason
      : typeof record?.name === "string"
        ? record.name
        : typeof record?.message === "string"
          ? record.message
          : message;
  throw new PackServiceError(CODES[code] ?? "failed", detail);
}

/** 只翻译宿主的失败，撤销等其余异常原样抛出。 */
async function rescue<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) return fail(error.code, error.message, error.details);
    throw error;
  }
}

const handlers = new Set<() => void>();

function subscribe(handler: () => void): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

let watching = false;

/**
 * 第一个订阅者到来时常驻订阅，之后一直跟随。宿主重启后 `rustWatch` 自动重订，宿主每次订阅先推一次 changed，
 * 订阅方因此重新读列表。
 */
function watch(): void {
  if (watching) return;
  watching = true;
  ftaiPacks.watch(() => {
    for (const handler of handlers) handler();
  });
}

export const pluginService = {
  /** 全部能力包（内置的在前）。 */
  async list(): Promise<PackEntry[]> {
    return rescue(ftaiPacks.list());
  },

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await rescue(ftaiPacks.setEnabled(id, enabled));
  },

  /** 安装；与已装的同名、又没给 `conflictAction` 时什么都不装，交回冲突。撤销会停掉下载与 git。 */
  async install(source: PackInstallSource, options: PackInstallOptions, control: AsyncControlOptions = {}): Promise<PackInstallResult> {
    return rescue(ftaiPacks.add(source, options, control.signal));
  },

  /** 从官方能力包市场安装或原地升级 `<name>@market`。 */
  async installFromMarket(name: string, control: AsyncControlOptions = {}): Promise<PackEntry> {
    return rescue(ftaiPacks.installFromMarket(name, control.signal));
  },

  async uninstall(id: string): Promise<void> {
    await rescue(ftaiPacks.delete(id));
  },

  /** 宿主推送的变化（收到后重读列表）；返回取消订阅。 */
  onChanged(handler: () => void): () => void {
    const unsubscribe = subscribe(handler);
    watch();
    return unsubscribe;
  },
};
