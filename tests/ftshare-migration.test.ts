// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FTSHARE_MIGRATION_KEY,
  FTSHARE_SOURCE_ID,
  createFtshareMigration,
  planFtshareConflictDisable,
  type FtshareMigrationServices,
} from "@/stores/react/ftshare-migration";
import { createApplication } from "@/stores/react/application";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { FtshareMigrationBanner } from "@/components/react/FtshareMigrationBanner";
import type {
  DataSourceEnablement,
  DataSourceSummary,
} from "@/services/data-sources.service";
import type { PackEntry } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type { McpServerEntry } from "@/services/mcp.service";
import { applicationFixture, hostSession } from "./helpers/react-application";
import { capabilitiesFixture } from "./helpers/react-capabilities";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/platform-info", () => ({ isMac: true, isWindows: false }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function makeSource(
  id: string,
  overrides: Partial<DataSourceSummary> = {},
): DataSourceSummary {
  return {
    id,
    name: id === "ftshare" ? "FTShare" : id,
    version: "1.4.0",
    protocolVersion: "1.0",
    supported: true,
    visibility: "public",
    auth: { type: "apiKey" },
    categories: [{ id: "stock", title: "股票", itemCount: 10 }],
    totalItemCount: 10,
    ...overrides,
  };
}

function makePack(overrides: Partial<PackEntry> = {}): PackEntry {
  return {
    id: "ftshare@manual-82a54d7705cb",
    name: "ftshare",
    namespace: "manual-82a54d7705cb",
    version: "1.0.0",
    displayName: "FTShare",
    builtin: false,
    enabled: true,
    path: "/tmp/packs/ftshare",
    apps: [],
    hooks: [],
    ...overrides,
  };
}

function makeSkill(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    id: "/tmp/skills/ftshare-market-data/SKILL.md",
    name: "ftshare-market-data",
    description: "FTShare market data",
    path: "/tmp/skills/ftshare-market-data/SKILL.md",
    scope: "user",
    enabled: true,
    modelInvocable: true,
    userInvocable: true,
    uninstallable: true,
    ...overrides,
  };
}

function makeMcp(overrides: Partial<McpServerEntry> = {}): McpServerEntry {
  return {
    name: "ftshare",
    config: {
      url: "https://market.ft.tech/mcp",
      enabled: true,
    },
    state: "ready",
    authStatus: "bearerToken",
    tools: [],
    ...overrides,
  };
}

function createMemoryPersistence(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    get: vi.fn(async <T,>(key: string, fallback: T): Promise<T> =>
      store.has(key) ? (structuredClone(store.get(key)) as T) : fallback,
    ),
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, structuredClone(value));
    }),
  };
}

function createMigrationHarness(options: {
  initialPersistence?: Record<string, unknown>;
  sources?: DataSourceSummary[];
  enablement?: Record<string, DataSourceEnablement>;
  packs?: PackEntry[];
  skills?: SkillEntry[];
  servers?: McpServerEntry[];
} = {}) {
  const persistence = createMemoryPersistence(options.initialPersistence);
  let sources = options.sources ?? [makeSource(FTSHARE_SOURCE_ID)];
  let enablement = options.enablement ?? {};
  const packs = options.packs ?? [];
  const skills = options.skills ?? [];
  const servers = options.servers ?? [];
  const listeners = new Set<() => void>();

  const services: FtshareMigrationServices = {
    persistence,
    data: {
      list: vi.fn(async () => sources),
      enablement: vi.fn(async () => enablement),
      onChanged: vi.fn((handler: () => void) => {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      }),
    },
    packs: {
      list: vi.fn(async () => packs),
      setEnabled: vi.fn(async () => {}),
    },
    skills: {
      list: vi.fn(async () => ({ skills, issues: [] })),
      setEnabled: vi.fn(async () => {}),
    },
    mcp: {
      list: vi.fn(async () => servers),
      setEnabled: vi.fn(async () => {}),
    },
    ensureDefaultDataSelection: vi.fn(async () => true),
  };

  const controller = createFtshareMigration(services);
  return {
    controller,
    services,
    persistence,
    listeners,
    setSources(next: DataSourceSummary[]) {
      sources = next;
    },
    setEnablement(next: Record<string, DataSourceEnablement>) {
      enablement = next;
    },
    emitDataChanged() {
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("planFtshareConflictDisable", () => {
  it("整包禁用 FTShare 专属能力包，不重复禁用其内部 Skill 和 MCP", () => {
    const ftPack = makePack({
      id: "ftshare@manual-1",
      name: "ftshare",
      displayName: "FTShare",
      installedFrom: {
        sourceType: "git",
        source: "https://github.com/FTShare-Lab/FTShare-skill.git",
      },
    });
    const childSkill = makeSkill({
      id: "pack:ftshare@manual-1/ftshare-market-data/SKILL.md",
      name: "ftshare-market-data",
      scope: "pack",
      pack: ftPack.id,
    });
    const childMcp = makeMcp({
      name: "ftshare-mcp",
      pack: ftPack.id,
    });
    const plan = planFtshareConflictDisable([ftPack], [childSkill], [childMcp]);
    expect(plan.packs.map((p) => p.id)).toEqual([ftPack.id]);
    expect(plan.skills).toEqual([]);
    expect(plan.servers).toEqual([]);
  });

  it("综合大能力包只禁用其中的 FTShare Skill/MCP，不误伤整个能力包及其他条目", () => {
    const megaPack = makePack({
      id: "fft-mega@manual-2",
      name: "fft-mega",
      displayName: "投研工具箱",
      description: "包含天气、日历与 ftshare 金融数据",
    });
    const ftSkill = makeSkill({
      id: "pack:fft-mega@manual-2/ftshare-market-data/SKILL.md",
      name: "ftshare-market-data",
      scope: "pack",
      pack: megaPack.id,
    });
    const otherSkill = makeSkill({
      id: "pack:fft-mega@manual-2/weather/SKILL.md",
      name: "weather",
      scope: "pack",
      pack: megaPack.id,
    });
    const ftMcp = makeMcp({
      name: "market-proxy",
      pack: megaPack.id,
      config: { url: "https://ftai.chat/api/ft-api/market", enabled: true },
    });
    const otherMcp = makeMcp({
      name: "github",
      pack: megaPack.id,
      config: { url: "https://api.github.com/mcp", enabled: true },
    });

    const plan = planFtshareConflictDisable(
      [megaPack],
      [ftSkill, otherSkill],
      [ftMcp, otherMcp],
    );
    expect(plan.packs).toEqual([]);
    expect(plan.skills.map((s) => s.id)).toEqual([ftSkill.id]);
    expect(plan.servers.map((s) => s.name)).toEqual(["market-proxy"]);
  });

  it("覆盖多种 MCP 识别信号，且跳过已停用、内置、repo 与插件注册项", () => {
    const builtinPack = makePack({
      id: "ftshare@builtin",
      builtin: true,
    });
    const disabledPack = makePack({
      id: "ftshare@manual-off",
      enabled: false,
    });
    const skillInDisabledPack = makeSkill({
      id: "pack:ftshare@manual-off/ftshare/SKILL.md",
      scope: "pack",
      pack: disabledPack.id,
    });
    const repoSkill = makeSkill({
      id: "/repo/.ftai/skills/ftshare/SKILL.md",
      scope: "repo",
    });
    const systemSkill = makeSkill({
      id: "builtin:ftshare",
      scope: "system",
    });
    const userSkillByOrigin = makeSkill({
      id: "/user/skills/cn-stocks/SKILL.md",
      name: "cn-stocks",
      installedFrom: {
        sourceType: "git",
        source: "https://github.com/FTShare-Lab/FTShare-skill#main",
      },
    });
    const mcpByEnv = makeMcp({
      name: "quant-data",
      config: {
        command: "python",
        args: ["server.py"],
        env: { FTSHARE_API_KEY: null },
        enabled: true,
      },
    });
    const mcpByArgs = makeMcp({
      name: "stdio-market",
      config: {
        command: "npx",
        args: ["-y", "@org/ft-share-mcp"],
        enabled: true,
      },
    });
    const mcpByBearerVar = makeMcp({
      name: "http-bearer",
      config: {
        url: "https://example.com/mcp",
        bearer_token_env_var: "FTSHARE_TOKEN",
        enabled: true,
      },
    });
    const mcpProviderOwned = makeMcp({
      name: "ftshare-provider",
      provider: "@ftai/some-plugin",
    });
    const mcpAlreadyDisabled = makeMcp({
      name: "ftshare-off",
      config: { url: "https://market.ft.tech/mcp", enabled: false },
    });

    const plan = planFtshareConflictDisable(
      [builtinPack, disabledPack],
      [skillInDisabledPack, repoSkill, systemSkill, userSkillByOrigin],
      [mcpByEnv, mcpByArgs, mcpByBearerVar, mcpProviderOwned, mcpAlreadyDisabled],
    );
    expect(plan.packs).toEqual([]);
    expect(plan.skills.map((s) => s.id)).toEqual([userSkillByOrigin.id]);
    expect(plan.servers.map((s) => s.name)).toEqual([
      "quant-data",
      "stdio-market",
      "http-bearer",
    ]);
  });
});

describe("createFtshareMigration", () => {
  it("情况 1：存在冲突能力时自动禁用、勾选 FTShare，并展示横幅直至用户手动关闭", async () => {
    const h = createMigrationHarness({
      packs: [makePack({ id: "ftshare@manual-1", displayName: "FTShare" })],
      skills: [makeSkill({ id: "/u/ftshare-helper/SKILL.md", name: "ftshare-helper" })],
      servers: [makeMcp({ name: "ftshare-mcp" })],
    });
    await h.controller.connect();

    expect(h.services.packs.setEnabled).toHaveBeenCalledWith("ftshare@manual-1", false);
    expect(h.services.skills.setEnabled).toHaveBeenCalledWith(
      "/u/ftshare-helper/SKILL.md",
      false,
    );
    expect(h.services.mcp.setEnabled).toHaveBeenCalledWith("ftshare-mcp", false, undefined);
    expect(h.services.ensureDefaultDataSelection).toHaveBeenCalledWith(FTSHARE_SOURCE_ID);

    const banner = h.controller.banner();
    expect(banner?.disabled.map((item) => [item.kind, item.label])).toEqual([
      ["pack", "FTShare"],
      ["skill", "ftshare-helper"],
      ["mcp", "ftshare-mcp"],
    ]);
    expect(h.listeners.size).toBe(0);

    await h.controller.dismiss();
    expect(h.controller.banner()).toBeNull();
    expect(h.persistence.store.get(FTSHARE_MIGRATION_KEY)).toEqual({
      version: 1,
      disabled: expect.any(Array),
      bannerDismissed: true,
    });
    h.controller.dispose();
  });

  it("情况 2：无冲突能力时静默勾选 FTShare，不展示横幅", async () => {
    const h = createMigrationHarness({
      packs: [makePack({ id: "docs@manual-1", name: "docs", displayName: "Docs" })],
      skills: [makeSkill({ name: "weather" })],
      servers: [makeMcp({ name: "github", config: { url: "https://api.github.com/mcp", enabled: true } })],
    });
    await h.controller.connect();

    expect(h.services.packs.setEnabled).not.toHaveBeenCalled();
    expect(h.services.skills.setEnabled).not.toHaveBeenCalled();
    expect(h.services.mcp.setEnabled).not.toHaveBeenCalled();
    expect(h.services.ensureDefaultDataSelection).toHaveBeenCalledWith(FTSHARE_SOURCE_ID);
    expect(h.controller.banner()).toBeNull();
    expect(h.persistence.store.get(FTSHARE_MIGRATION_KEY)).toEqual({
      version: 1,
      disabled: [],
      bannerDismissed: true,
    });
    h.controller.dispose();
  });

  it("FTShare 尚未预装完成时不提前禁用旧能力，待预装完成收到变更事件后自动执行一次", async () => {
    const h = createMigrationHarness({
      sources: [],
      servers: [makeMcp({ name: "ftshare" })],
    });
    await h.controller.connect();

    expect(h.services.mcp.setEnabled).not.toHaveBeenCalled();
    expect(h.services.ensureDefaultDataSelection).not.toHaveBeenCalled();
    expect(h.persistence.store.has(FTSHARE_MIGRATION_KEY)).toBe(false);
    expect(h.listeners.size).toBe(1);

    h.setSources([makeSource(FTSHARE_SOURCE_ID)]);
    h.emitDataChanged();
    await vi.waitFor(() => {
      expect(h.services.mcp.setEnabled).toHaveBeenCalledWith("ftshare", false, undefined);
    });
    await vi.waitFor(() => {
      expect(h.controller.banner()?.disabled).toHaveLength(1);
    });
    expect(h.services.ensureDefaultDataSelection).toHaveBeenCalledTimes(1);
    expect(h.listeners.size).toBe(0);
    h.controller.dispose();
  });

  it("用户已在设置页显式停用内置 FTShare 时尊重选择，不禁用冲突项也不强勾", async () => {
    const h = createMigrationHarness({
      enablement: { ftshare: { enabled: false, disabledCategoryIds: [] } },
      servers: [makeMcp({ name: "ftshare" })],
    });
    await h.controller.connect();

    expect(h.services.mcp.setEnabled).not.toHaveBeenCalled();
    expect(h.services.ensureDefaultDataSelection).not.toHaveBeenCalled();
    expect(h.controller.banner()).toBeNull();
    expect(h.persistence.store.get(FTSHARE_MIGRATION_KEY)).toEqual({
      version: 1,
      disabled: [],
      bannerDismissed: true,
    });
    h.controller.dispose();
  });

  it("严格一次性：已迁移过时不再重复禁用，且未关闭的横幅跨重启保留", async () => {
    const h = createMigrationHarness({
      initialPersistence: {
        [FTSHARE_MIGRATION_KEY]: {
          version: 1,
          disabled: [{ kind: "mcp", label: "ftshare" }],
          bannerDismissed: false,
        },
      },
      // 即使用户事后重新启用了 MCP 或安装了新 Skill，也不能再次禁用
      servers: [makeMcp({ name: "ftshare" })],
      skills: [makeSkill({ name: "ftshare-market-data" })],
    });
    await h.controller.connect();

    expect(h.services.mcp.setEnabled).not.toHaveBeenCalled();
    expect(h.services.skills.setEnabled).not.toHaveBeenCalled();
    expect(h.services.ensureDefaultDataSelection).not.toHaveBeenCalled();
    expect(h.controller.banner()?.disabled).toEqual([
      { kind: "mcp", label: "ftshare" },
    ]);
    h.controller.dispose();
  });
});

describe("workspace & FtshareMigrationBanner 集成", () => {
  it("默认勾选追加 ftshare 保留其他源、更新待发草稿、不改历史会话，且横幅以低干扰样式展示并支持中英切换与关闭", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const cap = capabilitiesFixture();
    const base = applicationFixture();
    // 预置用户已有另一个默认数据源勾选
    const memPersistence = createMemoryPersistence({
      "session:data-source-selections": [{ sourceId: "custom-source" }],
    });
    const ftPack = makePack({ id: "ftshare@manual-1", displayName: "FTShare" });
    const ftMcp = makeMcp({ name: "ftshare-mcp" });
    let installedSources: DataSourceSummary[] = [makeSource("custom-source")];
    const dataListeners = new Set<() => void>();
    const services = {
      ...base.services,
      foundation: {
        ...base.services.foundation,
        persistence: {
          ...base.services.foundation.persistence,
          get: memPersistence.get,
          set: memPersistence.set,
        },
      },
      capabilities: {
        ...cap.services.capabilities!,
        packs: {
          ...cap.services.capabilities!.packs,
          list: vi.fn(async () => [ftPack]),
        },
        skills: {
          ...cap.services.capabilities!.skills,
          list: vi.fn(async () => ({ skills: [], issues: [] })),
        },
        mcp: {
          ...cap.services.capabilities!.mcp,
          list: vi.fn(async () => [ftMcp]),
        },
      },
      composer: {
        ...base.services.composer,
        data: {
          ...base.services.composer.data,
          list: vi.fn(async () => installedSources),
          enablement: vi.fn(async () => ({})),
          onChanged: vi.fn((handler: () => void) => {
            dataListeners.add(handler);
            return () => {
              dataListeners.delete(handler);
            };
          }),
        },
      },
    };
    const application = createApplication(services);
    await application.ready;
    // 建立一个已有历史会话和一个待发新对话草稿（此时 ftshare 还在后台预装）
    base.events.sessions.emit({
      ready: true,
      sessions: [hostSession("old", { title: "history", dataSourceSelections: [] })],
      sideChats: [],
    });
    application.workspace.newChat(null);

    // 模拟 ftshare 预装完成并通知变更
    installedSources = [makeSource("custom-source"), makeSource(FTSHARE_SOURCE_ID)];
    for (const listener of [...dataListeners]) listener();

    await vi.waitFor(() => {
      expect(application.ftshareMigration?.banner()).not.toBeNull();
    });

    // 验证默认勾选与待发草稿均追加了 ftshare，且未覆盖 custom-source，历史会话未改动
    expect(application.workspace.store.getState().defaultDataSelections).toEqual([
      { sourceId: "custom-source" },
      { sourceId: "ftshare" },
    ]);
    const pendingSession = [...application.workspace.store.getState().sessions.values()].find(
      (s) => s.pending,
    );
    expect(pendingSession?.dataSourceSelections).toEqual([
      { sourceId: "custom-source" },
      { sourceId: "ftshare" },
    ]);
    expect(application.workspace.getSession("old")?.dataSourceSelections).toBeUndefined();

    // 真实 DOM 渲染横幅
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      application.dispose();
      container.remove();
    });

    await application.foundation.preferences.setLocale("zh-CN");
    await act(async () => {
      root.render(
        h(
          StrictMode,
          null,
          h(
            ApplicationProvider,
            { application },
            h(
              CoreMessagesProvider,
              { messages: application.foundation.messages },
              h(
                TooltipProvider,
                null,
                h(FtshareMigrationBanner),
              ),
            ),
          ),
        ),
      );
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("FTShare");
    expect(status?.textContent).toContain("ftshare-mcp");
    // 不做单行截断，也不依赖浏览器原生 title 气泡预览全文
    expect(status?.querySelector(".truncate")).toBeNull();
    expect(status?.querySelector("[title]")).toBeNull();
    // 不使用警告样式，也不提供「前往管理」按钮，只保留关闭按钮
    expect(status?.querySelector(".text-warning")).toBeNull();
    expect(status?.querySelectorAll("button")).toHaveLength(1);

    // 切换英文无需重启，文案实时同步更新
    await act(async () => {
      await application.foundation.preferences.setLocale("en-US");
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "automatically disabled",
    );

    // 点击关闭后横幅消失
    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss notice"]',
    );
    expect(dismissButton).not.toBeNull();
    await act(async () => {
      dismissButton!.click();
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
});
