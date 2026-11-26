import { createStore } from "zustand/vanilla";
import type {
  DataSourceEnablement,
  DataSourceSummary,
} from "@/services/data-sources.service";
import type { PackEntry } from "@/services/plugin.service";
import type { SkillEntry, SkillList } from "@/services/skill.service";
import type { McpServerEntry } from "@/services/mcp.service";
import type { PersistenceService } from "@/types/persistence";
import { logger } from "@/lib/logger";

export const FTSHARE_SOURCE_ID = "ftshare";
export const FTSHARE_MIGRATION_KEY = "data-sources:ftshare-migration-v1";

export type FtshareDisabledItemKind = "pack" | "skill" | "mcp";

export interface FtshareDisabledItem {
  kind: FtshareDisabledItemKind;
  /** 供横幅展示的名称（能力包显示名、Skill 名或 MCP 服务器名）。 */
  label: string;
}

export interface FtshareMigrationRecord {
  version: 1;
  disabled: FtshareDisabledItem[];
  bannerDismissed: boolean;
}

export interface FtshareConflictPlan {
  packs: PackEntry[];
  skills: SkillEntry[];
  servers: McpServerEntry[];
}

export interface FtshareMigrationBanner {
  disabled: readonly FtshareDisabledItem[];
}

export interface FtshareMigrationServices {
  persistence: Pick<PersistenceService, "get" | "set">;
  data: {
    list: () => Promise<DataSourceSummary[]>;
    enablement: () => Promise<Record<string, DataSourceEnablement>>;
    onChanged: (handler: () => void) => () => void;
  };
  packs: {
    list: () => Promise<PackEntry[]>;
    setEnabled: (id: string, enabled: boolean) => Promise<void>;
  };
  skills: {
    list: () => Promise<SkillList>;
    setEnabled: (id: string, enabled: boolean) => Promise<void>;
  };
  mcp: {
    list: () => Promise<McpServerEntry[]>;
    setEnabled: (name: string, enabled: boolean, pack?: string) => Promise<void>;
  };
  ensureDefaultDataSelection: (sourceId: string) => Promise<boolean>;
}

const FTSHARE_TEXT_RE = /(?:ftshare|\bft[-_\s]share\b)/i;
const FTSHARE_ENV_RE = /^ftshare(?:_|$)/i;
const FTSHARE_HOST = "market.ft.tech";

/** 名称、来源或命令参数中是否指向 FTShare。 */
export function matchesFtshareText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.length > 0 && FTSHARE_TEXT_RE.test(value);
}

/** URL 是否指向 FTShare 官网/网关或 FtAi 的 FTShare 代理路由。 */
export function matchesFtshareUrl(value: string | null | undefined): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  if (FTSHARE_TEXT_RE.test(value)) return true;
  const lowered = value.toLowerCase();
  if (lowered.includes("/api/ft-api") || lowered.includes("/ft-api/")) {
    return true;
  }
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (host === FTSHARE_HOST || host.endsWith(`.${FTSHARE_HOST}`)) {
      return true;
    }
  } catch {
    // 非标准 URL（如命令行模板参数）回退到域名片段检查。
    if (lowered.includes(FTSHARE_HOST)) return true;
  }
  return false;
}

/** 环境变量名是否属于 FTShare 凭据/配置。 */
export function matchesFtshareEnvName(name: string | null | undefined): boolean {
  return typeof name === "string" && name.length > 0 && FTSHARE_ENV_RE.test(name.trim());
}

/** 能力包本身是否是 FTShare 专属包（不含内置包，不按泛化简介误判综合大包）。 */
export function isFtsharePack(pack: PackEntry): boolean {
  if (pack.builtin || !pack.enabled) return false;
  if (
    matchesFtshareText(pack.name) ||
    matchesFtshareText(pack.displayName) ||
    matchesFtshareText(pack.installedFrom?.source)
  ) {
    return true;
  }
  if (pack.locales) {
    for (const locale of Object.values(pack.locales)) {
      if (matchesFtshareText(locale.displayName)) return true;
    }
  }
  return false;
}

/** Skill 是否属于 FTShare 冲突项（仅用户级或能力包内启用中的条目）。 */
export function isFtshareSkill(skill: SkillEntry): boolean {
  if (!skill.enabled) return false;
  if (skill.scope !== "user" && skill.scope !== "pack") return false;
  return (
    matchesFtshareText(skill.name) ||
    matchesFtshareText(skill.displayName) ||
    matchesFtshareText(skill.installedFrom?.source)
  );
}

/** MCP 服务器是否属于 FTShare 冲突项（排除插件注册的只读服务器和已停用项）。 */
export function isFtshareMcpServer(server: McpServerEntry): boolean {
  if (server.provider !== undefined) return false;
  if (server.config.enabled === false) return false;
  if (
    matchesFtshareText(server.name) ||
    matchesFtshareText(server.serverInfo?.name) ||
    matchesFtshareText(server.serverInfo?.title)
  ) {
    return true;
  }
  if (matchesFtshareUrl(server.config.url)) return true;
  if (matchesFtshareText(server.config.command)) return true;
  if (
    server.config.args?.some(
      (arg) => matchesFtshareText(arg) || matchesFtshareUrl(arg),
    )
  ) {
    return true;
  }
  if (Object.keys(server.config.env ?? {}).some(matchesFtshareEnvName)) {
    return true;
  }
  if (
    server.config.env_vars?.some((entry) =>
      matchesFtshareEnvName(typeof entry === "string" ? entry : entry.name),
    )
  ) {
    return true;
  }
  if (matchesFtshareEnvName(server.config.bearer_token_env_var)) return true;
  if (
    Object.values(server.config.env_http_headers ?? {}).some(
      matchesFtshareEnvName,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 规划本次迁移需要禁用的冲突项：
 * - FTShare 专属能力包整包禁用（其内部的 Skill / MCP 随之整体失效，不重复禁用和重复提示）；
 * - 已处于停用状态的能力包里的 Skill / MCP 原本就未生效，跳过；
 * - 综合能力包中夹带的 FTShare Skill / MCP 仅禁用该条目，不误伤整个能力包。
 */
export function planFtshareConflictDisable(
  packs: readonly PackEntry[],
  skills: readonly SkillEntry[],
  servers: readonly McpServerEntry[],
): FtshareConflictPlan {
  const inactivePackIds = new Set<string>(
    packs.filter((pack) => !pack.enabled).map((pack) => pack.id),
  );
  const matchedPacks = packs.filter(isFtsharePack);
  for (const pack of matchedPacks) {
    inactivePackIds.add(pack.id);
  }
  const matchedSkills = skills.filter(
    (skill) =>
      !(skill.pack && inactivePackIds.has(skill.pack)) && isFtshareSkill(skill),
  );
  const matchedServers = servers.filter(
    (server) =>
      !(server.pack && inactivePackIds.has(server.pack)) &&
      isFtshareMcpServer(server),
  );
  return {
    packs: matchedPacks,
    skills: matchedSkills,
    servers: matchedServers,
  };
}

function parseDisabledItem(raw: unknown): FtshareDisabledItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const kind = candidate.kind;
  const label = candidate.label;
  if (
    (kind !== "pack" && kind !== "skill" && kind !== "mcp") ||
    typeof label !== "string" ||
    !label.trim()
  ) {
    return null;
  }
  return { kind, label };
}

export function parseMigrationRecord(raw: unknown): FtshareMigrationRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  const disabled = Array.isArray(candidate.disabled)
    ? candidate.disabled
        .map(parseDisabledItem)
        .filter((item): item is FtshareDisabledItem => item !== null)
    : [];
  const bannerDismissed =
    candidate.bannerDismissed === true || disabled.length === 0;
  return { version: 1, disabled, bannerDismissed };
}

/**
 * FTShare 内置数据源一次性迁移：
 * 1. 等待内置 `ftshare` 数据源安装就绪；若用户已在设置页显式停用则尊重选择，不禁用冲突项。
 * 2. 检查并停用可能冲突的 FTShare 能力包 / Skill / MCP，同时将 `ftshare` 追加进默认数据勾选与待发新对话草稿。
 * 3. 若本次实际停用了任意冲突项，在主内容区顶部展示可关闭横幅，直到用户显式关闭。
 */
export function createFtshareMigration(services: FtshareMigrationServices) {
  const store = createStore(() => ({
    record: null as FtshareMigrationRecord | null,
  }));
  let disposed = false;
  let connected = false;
  let completed = false;
  let running = false;
  let retryPending = false;
  let stopWatching: (() => void) | undefined;

  function stopWatch() {
    stopWatching?.();
    stopWatching = undefined;
  }

  async function persistRecord(record: FtshareMigrationRecord): Promise<boolean> {
    try {
      await services.persistence.set(FTSHARE_MIGRATION_KEY, record);
      return true;
    } catch (error) {
      logger.warn("[react:ftshare-migration] saving migration state failed", error);
      return false;
    }
  }

  async function attempt(): Promise<void> {
    if (disposed || completed) return;
    if (running) {
      retryPending = true;
      return;
    }
    running = true;
    try {
      let sources: DataSourceSummary[];
      let enablement: Record<string, DataSourceEnablement>;
      try {
        [sources, enablement] = await Promise.all([
          services.data.list(),
          services.data.enablement(),
        ]);
      } catch (error) {
        logger.warn("[react:ftshare-migration] reading data sources failed", error);
        return;
      }
      if (disposed || completed) return;

      const ftshare = sources.find((source) => source.id === FTSHARE_SOURCE_ID);
      if (!ftshare || !ftshare.supported) {
        // 后台预装可能尚未完成，或用户已卸载：保持监听，绝不提前禁用用户的旧工具。
        return;
      }
      if (enablement[FTSHARE_SOURCE_ID]?.enabled === false) {
        // 用户已在设置页显式停用内置 FTShare：尊重其选择，仅记下迁移完成。
        const skipped: FtshareMigrationRecord = {
          version: 1,
          disabled: [],
          bannerDismissed: true,
        };
        if (await persistRecord(skipped)) {
          completed = true;
          stopWatch();
          if (!disposed) store.setState({ record: skipped });
        }
        return;
      }

      let packs: PackEntry[];
      let skillList: SkillList;
      let servers: McpServerEntry[];
      try {
        [packs, skillList, servers] = await Promise.all([
          services.packs.list(),
          services.skills.list(),
          services.mcp.list(),
        ]);
      } catch (error) {
        logger.warn("[react:ftshare-migration] reading capabilities failed", error);
        return;
      }
      if (disposed || completed) return;

      const plan = planFtshareConflictDisable(packs, skillList.skills, servers);
      const disabled: FtshareDisabledItem[] = [];

      for (const pack of plan.packs) {
        if (disposed) return;
        try {
          await services.packs.setEnabled(pack.id, false);
          disabled.push({
            kind: "pack",
            label: pack.displayName?.trim() || pack.name,
          });
        } catch (error) {
          logger.warn("[react:ftshare-migration] disabling pack failed", {
            id: pack.id,
            error,
          });
        }
      }
      for (const skill of plan.skills) {
        if (disposed) return;
        try {
          await services.skills.setEnabled(skill.id, false);
          disabled.push({
            kind: "skill",
            label: skill.displayName?.trim() || skill.name,
          });
        } catch (error) {
          logger.warn("[react:ftshare-migration] disabling skill failed", {
            id: skill.id,
            error,
          });
        }
      }
      for (const server of plan.servers) {
        if (disposed) return;
        try {
          await services.mcp.setEnabled(server.name, false, server.pack);
          disabled.push({
            kind: "mcp",
            label: server.name,
          });
        } catch (error) {
          logger.warn("[react:ftshare-migration] disabling MCP server failed", {
            name: server.name,
            pack: server.pack,
            error,
          });
        }
      }

      if (disposed) return;
      try {
        await services.ensureDefaultDataSelection(FTSHARE_SOURCE_ID);
      } catch (error) {
        logger.warn(
          "[react:ftshare-migration] selecting default FTShare data source failed",
          error,
        );
        return;
      }
      if (disposed) return;

      const record: FtshareMigrationRecord = {
        version: 1,
        disabled,
        bannerDismissed: disabled.length === 0,
      };
      if (await persistRecord(record)) {
        completed = true;
        stopWatch();
        if (!disposed) store.setState({ record });
      }
    } finally {
      running = false;
      if (retryPending && !disposed && !completed) {
        retryPending = false;
        void attempt();
      } else {
        retryPending = false;
      }
    }
  }

  return {
    store,
    banner(): FtshareMigrationBanner | null {
      const record = store.getState().record;
      if (!record || record.bannerDismissed || record.disabled.length === 0) {
        return null;
      }
      return {
        disabled: record.disabled,
      };
    },
    async connect(): Promise<void> {
      if (connected || disposed) return;
      connected = true;
      let saved: unknown;
      try {
        saved = await services.persistence.get<unknown>(
          FTSHARE_MIGRATION_KEY,
          null,
        );
      } catch (error) {
        logger.warn(
          "[react:ftshare-migration] migration preference unavailable",
          error,
        );
        return;
      }
      if (disposed) return;
      const existing = parseMigrationRecord(saved);
      if (existing) {
        completed = true;
        store.setState({ record: existing });
        return;
      }
      stopWatching = services.data.onChanged(() => {
        void attempt();
      });
      await attempt();
    },
    async dismiss(): Promise<void> {
      const current = store.getState().record;
      if (disposed || !current || current.bannerDismissed) return;
      const next: FtshareMigrationRecord = { ...current, bannerDismissed: true };
      store.setState({ record: next });
      await persistRecord(next);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      stopWatch();
    },
  };
}

export type ReactFtshareMigration = ReturnType<typeof createFtshareMigration>;
