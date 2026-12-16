import { createStore } from "zustand/vanilla";
import type {
  pluginService,
  PackInstallSource,
} from "@/services/plugin.service";
import { PackServiceError } from "@/services/plugin.service";
import type {
  skillService,
  SkillEntry,
  SkillInstallSource,
  SkillIssue,
} from "@/services/skill.service";
import { SkillError } from "@/services/skill.service";
import type {
  mcpService,
  McpResourceList,
  McpServerConfigInput,
} from "@/services/mcp.service";
import { McpError } from "@/services/mcp.service";
import type { fetchMarketplaceCatalog } from "@/services/plugin-marketplace.service";
import type { dialogService } from "@/services/dialog.service";
import type { trackingService } from "@/services/tracking.service";
import type { openInSystemBrowser } from "@/services/external-link.service";
import type { ReactComposer } from "./composer";
import type { ReactWorkspace } from "./workspace";
import { resolveSessionWorkspace } from "@/lib/workspace";
import { skillIssueKey } from "@/lib/skill-presentation";
import { createCapabilityMarket } from "./capability-market";

/** `plugins` 是 TS 插件（插件市场与装着的插件），`packs` 是能力包。 */
export type CapabilityTab = "plugins" | "packs" | "skills" | "mcp";
export type CapabilityLocation = {
  tab: CapabilityTab;
  id?: string;
  pack?: string;
  /** 从「技能 / MCP」列表打开能力包条目时设为 false，保持停留在原分区导航高亮；未传或 true 表示从能力包详情下钻。 */
  fromPack?: boolean;
  editor?: "new" | "edit";
};
export interface CapabilityServices {
  packs: typeof pluginService;
  skills: typeof skillService;
  mcp: typeof mcpService;
  market: typeof fetchMarketplaceCatalog;
  chooseDirectory: typeof dialogService.chooseDirectory;
  openExternal: typeof openInSystemBrowser;
  tracking: Pick<
    typeof trackingService,
    | "trackSkillInstall"
    | "trackSkillToggle"
    | "trackPluginToggle"
    | "trackMcpToggle"
  >;
}

/** 公共错误码只在状态层翻译；能力包条目与独立 Skill/MCP 始终保留宿主归属。 */
export function capabilityError(
  error: unknown,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (error instanceof PackServiceError)
    return t(`settings.pluginSettings.errors.${error.code}`, {
      detail: error.detail,
    });
  if (error instanceof SkillError)
    return t(`capabilityCenter.skills.errors.${error.code}`, {
      detail: error.detail,
      reason: error.issue ? t(skillIssueKey(error.issue)) : error.detail,
    });
  if (error instanceof McpError) {
    if (error.code === "serverExists")
      return t("settings.mcpEditor.duplicateName");
    if (error.code === "serverNotFound")
      return t("settings.mcpErrors.notFound");
    if (error.code === "oauthUnsupported")
      return t("settings.mcpErrors.oauthUnsupported");
    if (error.detail) return error.detail;
  }
  return error instanceof Error ? error.message : String(error);
}

export function createCapabilities(
  services: CapabilityServices,
  composer: ReactComposer,
  workspace: ReactWorkspace,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    location: { tab: "plugins" } as CapabilityLocation,
    skills: [] as SkillEntry[],
    issues: [] as SkillIssue[],
    loaded: false,
    loading: false,
    error: null as unknown,
    busy: new Set<string>() as ReadonlySet<string>,
    oauth: {} as Record<
      string,
      { pending: boolean; success?: boolean; error?: string }
    >,
  }));
  const market = createCapabilityMarket(services.market);
  let disposed = false,
    connected = false,
    generation = 0,
    cwd: string | undefined;
  const stops: (() => void)[] = [],
    controllers = new Map<string, AbortController>();
  function currentCwd() {
    const state = workspace.store.getState();
    return (
      resolveSessionWorkspace(
        state.currentSessionId
          ? state.sessions.get(state.currentSessionId)
          : undefined,
        [...state.projects],
      ).cwd || undefined
    );
  }
  async function refreshSkills() {
    const token = ++generation,
      path = currentCwd();
    cwd = path;
    store.setState({ loading: true, error: null });
    try {
      const value = await services.skills.list(path);
      if (!disposed && token === generation)
        store.setState({
          skills: value.skills,
          issues: value.issues,
          loaded: true,
        });
    } catch (error) {
      if (!disposed && token === generation) store.setState({ error });
    } finally {
      if (!disposed && token === generation) store.setState({ loading: false });
    }
  }
  async function refresh() {
    if (disposed) return;
    await Promise.all([refreshSkills(), composer.refresh()]);
  }
  async function syncComposer() {
    // composer 继续持有既有目录和每个输入框的 Skill 投影，不建立另一份可编辑业务镜像。
    await Promise.all([
      refresh(),
      ...[...composer.store.getState().skills].map(([id, value]) =>
        composer.loadSkills(id, value.cwd),
      ),
    ]);
  }
  async function perform<T>(
    key: string,
    action: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    if (disposed || store.getState().busy.has(key)) return;
    const controller = new AbortController();
    controllers.set(key, controller);
    store.setState((state) => ({
      busy: new Set([...state.busy, key]),
      error: null,
    }));
    try {
      const value = await action(controller.signal);
      if (!disposed) await syncComposer();
      return disposed ? undefined : value;
    } catch (error) {
      if (!disposed && !controller.signal.aborted) {
        store.setState({ error });
        throw error;
      }
    } finally {
      controllers.delete(key);
      if (!disposed)
        store.setState((state) => ({
          busy: new Set([...state.busy].filter((item) => item !== key)),
        }));
    }
  }
  function navigate(location: CapabilityLocation) {
    if (!disposed) store.setState({ location });
  }
  return {
    store,
    market,
    services,
    refresh,
    navigate,
    connect() {
      if (disposed || connected) return;
      connected = true;
      composer.ensureConnected();
      stops.push(
        services.packs.onChanged(() => {
          market.invalidate();
        }),
        services.skills.onChanged(() => {
          void syncComposer();
        }),
        services.mcp.onEvent((event) => {
          if (event.type === "oauth" && !disposed)
            store.setState((state) => ({
              oauth: {
                ...state.oauth,
                [event.name]: {
                  pending: false,
                  success: event.success,
                  error: event.error,
                },
              },
            }));
        }),
        workspace.store.subscribe(() => {
          if (currentCwd() !== cwd) void refreshSkills();
        }),
      );
      void refreshSkills();
    },
    valid(location: CapabilityLocation) {
      // TS 插件的详情按包名找，装着的与市场上的都可能是，详情页自己处理找不到的情况
      if (location.tab === "plugins") return true;
      if (
        location.pack &&
        !composer.store
          .getState()
          .packs.some((pack) => pack.id === location.pack)
      )
        return false;
      if (!location.id || location.editor === "new") return true;
      if (location.tab === "packs") {
        // 能力包详情同时支持已安装与市场条目：市场尚未加载完时先放行，由详情页处理加载态与找不到。
        if (
          composer.store
            .getState()
            .packs.some(
              (pack) => pack.id === location.id || pack.name === location.id,
            )
        )
          return true;
        const marketState = market.store.getState();
        if (marketState.loading || marketState.catalog === undefined)
          return true;
        return Boolean(
          marketState.catalog?.packs.some(
            (entry) =>
              entry.name === location.id || entry.installedId === location.id,
          ),
        );
      }
      if (location.tab === "skills")
        return (
          !store.getState().loaded ||
          store
            .getState()
            .skills.some(
              (skill) =>
                skill.id === location.id && skill.pack === location.pack,
            )
        );
      return composer.store
        .getState()
        .servers.some(
          (server) =>
            server.provider === undefined && server.name === location.id && server.pack === location.pack,
        );
    },
    setPackEnabled: (id: string, enabled: boolean) =>
      perform(`pack:${id}`, async () => {
        await services.packs.setEnabled(id, enabled);
        services.tracking.trackPluginToggle(id, enabled);
      }),
    removePack: (id: string) =>
      perform(`pack:${id}`, () => services.packs.uninstall(id)),
    installPack: (
      source: PackInstallSource,
      options: Parameters<typeof pluginService.install>[1] = {},
    ) =>
      perform("install:pack", (signal) =>
        services.packs.install(source, options, { signal }),
      ),
    installMarketPack: (name: string) =>
      perform("install:pack", (signal) =>
        services.packs.installFromMarket(name, { signal }),
      ),
    setSkillEnabled: (id: string, enabled: boolean) =>
      perform(`skill:${id}`, async () => {
        await services.skills.setEnabled(id, enabled);
        services.tracking.trackSkillToggle(id, enabled);
      }),
    removeSkill: (skill: SkillEntry) =>
      perform(`skill:${skill.id}`, () => services.skills.uninstall(skill.path)),
    async installSkill(source: SkillInstallSource) {
      const path = await perform("install:skill", (signal) =>
        services.skills.install(source, { signal }),
      );
      // perform 已重读技能列表，按安装路径找回技能 id（同 0.12，找不到时为空串）；只报来源类型，不报 source 里的本地路径与 URL。
      if (path !== undefined)
        services.tracking.trackSkillInstall(
          store.getState().skills.find((skill) => skill.path === path)?.id ?? "",
          source.type,
        );
      return path;
    },
    setMcpEnabled: (name: string, enabled: boolean, pack?: string) =>
      perform(mcpKey(name, pack), async () => {
        await services.mcp.setEnabled(name, enabled, pack);
        services.tracking.trackMcpToggle(name, enabled);
        composer.remindMcpFailure(name, pack);
      }),
    removeMcp: (name: string) =>
      perform(mcpKey(name), async () => {
        await services.mcp.remove(name);
        composer.remindMcpFailure(name);
      }),
    saveMcp: (name: string, config: McpServerConfigInput, editing: boolean) =>
      perform(mcpKey(name), async () => {
        if (editing) await services.mcp.update(name, config);
        else await services.mcp.add(name, config);
        composer.remindMcpFailure(name);
      }),
    reloadMcp: () => perform("reload:mcp", () => services.mcp.reload()),
    async login(name: string) {
      if (disposed || store.getState().oauth[name]?.pending) return;
      store.setState((state) => ({
        oauth: { ...state.oauth, [name]: { pending: true } },
      }));
      try {
        const url = await services.mcp.login(name);
        if (!disposed) await services.openExternal(url);
      } catch (error) {
        if (!disposed) {
          store.setState((state) => ({
            error,
            oauth: {
              ...state.oauth,
              [name]: { pending: false, error: capabilityError(error, t) },
            },
          }));
          throw error;
        }
      }
    },
    /** Skill 的正文：插件注册的随列表给出（`content`，没有文件可读），目录里的读 SKILL.md。 */
    document(path: string, content?: string) {
      return reader(
        () => content === undefined ? services.skills.readDocument(path) : Promise.resolve(content),
        () => !disposed,
      );
    },
    /** 页面独占读取器（同 document）；卸载立即作废，远端无取消契约时不假称请求已中止。 */
    resources(name: string) {
      return reader<McpResourceList>(
        () => services.mcp.resources(name),
        () => !disposed,
      );
    },
    cancelInstall(kind: "pack" | "skill") {
      controllers.get(`install:${kind}`)?.abort();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      for (const stop of stops.splice(0).reverse()) stop();
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      market.dispose();
    },
  };
}
/** MCP 的忙碌键；界面用它查 `busy`，不自己拼。 */
export function mcpKey(name: string, pack?: string) {
  return `mcp:${JSON.stringify([pack ?? null, name])}`;
}
function reader<T>(load: () => Promise<T>, alive: () => boolean) {
  const store = createStore(() => ({
    data: undefined as T | undefined,
    loading: false,
    error: null as unknown,
  }));
  let disposed = false,
    revision = 0;
  return {
    store,
    activate() {
      if (alive()) disposed = false;
    },
    async refresh() {
      if (disposed || !alive()) return;
      const token = ++revision;
      store.setState({ loading: true, error: null });
      try {
        const data = await load();
        if (!disposed && alive() && token === revision)
          store.setState({ data });
      } catch (error) {
        if (!disposed && alive() && token === revision)
          store.setState({ error });
      } finally {
        if (!disposed && alive() && token === revision)
          store.setState({ loading: false });
      }
    },
    dispose() {
      disposed = true;
      revision++;
    },
  };
}
export type ReactCapabilities = ReturnType<typeof createCapabilities>;
