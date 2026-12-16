import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconBox,
  IconChevronDown,
  IconChevronRight,
  IconCircleArrowUp,
  IconKey,
  IconPencil,
  IconPlus,
  IconRefresh,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  pluginDisplayName,
  pluginDisplayDescription,
  pluginDisplayTags,
  categoryDisplayName,
} from "@/lib/plugin-presentation";
import {
  skillDisplayName,
  skillDisplayDescription,
  skillIssueKey,
} from "@/lib/skill-presentation";
import { cn } from "@/lib/utils";
import { marketplaceErrorCode } from "@/services/plugin-marketplace.service";
import type { PackEntry, PackMarketEntry } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type { McpServerEntry } from "@/services/mcp.service";
import {
  capabilityError,
  mcpKey,
  type CapabilityTab,
} from "@/stores/react/capabilities";
import {
  configSummary,
  serverTitle,
} from "../../app/mcp/mcp-presentation";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { StatusDot } from "../ui/StatusDot";
import { Switch } from "../ui/Switch";
import { PageHeading } from "../ui/PageHeading";
import { EmptyState } from "../ui/EmptyState";
import { Skeleton } from "../ui/Skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { Install } from "./Install";
import {
  CapabilityHoverCard,
  CapabilitySearch,
  ErrorText,
  FilterPills,
  Glyph,
  SectionTitle,
  StatusBadge,
  TooltipButton,
  marketDisplayVersion,
  packErrorText,
  packSourceLabel,
  resolveMarketItem,
  resolvePackGlyphSource,
  useCapabilities,
  useCapabilityAction,
  useMarketPackInstall,
  type MarketItem,
} from "./common";
import {
  PackDetail,
  SkillDetail,
  McpDetail,
  Stop,
  linkProps,
  mcpStatusDisplay,
  skillScopeLabel,
} from "./Details";
import { TsPluginCenter, TsPluginDetail, TsPluginTitle } from "./TsPlugins";
import { McpEditor } from "./McpEditor";

type Translate = ReturnType<typeof useCoreMessages>["t"];

const CAPABILITY_TABS: readonly CapabilityTab[] = [
  "plugins",
  "packs",
  "skills",
  "mcp",
];

/** 技能的展示函数按插件字段识别内置技能；技能条目里这个字段叫 pack。 */
const skillView = (skill: SkillEntry) => ({ ...skill, pluginId: skill.pack });

/** 从能力包详情下钻到技能/MCP；从技能/MCP 列表点开时 fromPack 为 false，停留在原分区。 */
const drilledFromPack = (location: { pack?: string; fromPack?: boolean }) =>
  Boolean(location.pack && location.fromPack !== false);

/** 能力中心的顶栏左侧：四个分区（插件、能力包、技能、MCP），进入详情后接上下钻路径。 */
export function CapabilityToolbar() {
  const cap = useCapabilities(),
    state = useStore(cap.store),
    app = useApplication(),
    { t } = useCoreMessages(),
    packs = useStore(app.composer.store, (s) => s.packs),
    servers = useStore(app.composer.store, (s) => s.servers),
    catalog = useStore(cap.market.store, (s) => s.catalog);
  const location = state.location,
    // 仅从能力包详情下钻到技能/MCP 时归属「能力包」面包屑。
    showPackCrumb = drilledFromPack(location),
    active = showPackCrumb ? "packs" : location.tab;
  const parent = showPackCrumb
    ? packs.find((item) => item.id === location.pack)
    : undefined;
  let name = "";
  if (showPackCrumb) {
    name =
      location.tab === "skills"
        ? state.skills.find(
            (item) => item.id === location.id && item.pack === location.pack,
          )?.name ??
          location.id ??
          ""
        : location.id ?? "";
  } else if (location.id && !location.editor && location.tab !== "plugins") {
    if (location.tab === "packs") {
      const pack = packs.find((item) => item.id === location.id);
      const marketItem = catalog?.packs.find(
        (entry) =>
          entry.name === location.id || entry.installedId === location.id,
      );
      name = pack
        ? pluginDisplayName(pack, t)
        : marketItem
          ? pluginDisplayName(marketItem, t)
          : location.id;
    } else if (location.tab === "skills") {
      const skill = state.skills.find(
        (item) => item.id === location.id && item.pack === location.pack,
      );
      name = skill
        ? skillDisplayName(skillView(skill), t)
        : location.id;
    } else {
      const server = servers.find(
        (item) => item.name === location.id && item.pack === location.pack,
      );
      name = server ? serverTitle(server) : location.id;
    }
  }
  return (
    <div className="page-toolbar-path window-no-drag">
      <nav
        className="flex shrink-0 items-center gap-1"
        aria-label={t("capabilityCenter.navigationLabel")}
      >
        {CAPABILITY_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            className={cn(
              "cap-toolbar-tab window-no-drag",
              active === tab && "is-active",
            )}
            onClick={() => cap.navigate({ tab })}
          >
            {t(`capabilityCenter.tabs.${tab}`)}
          </button>
        ))}
      </nav>
      {showPackCrumb && (
        <>
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-tertiary" />
          <button
            type="button"
            className="window-no-drag min-w-0 truncate rounded-md px-1 py-0.5 hover:bg-accent"
            onClick={() => cap.navigate({ tab: "packs", id: location.pack })}
          >
            {parent ? pluginDisplayName(parent, t) : location.pack}
          </button>
        </>
      )}
      {name && (
        <>
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-tertiary" />
          <span className="truncate">{name}</span>
        </>
      )}
      {location.tab === "plugins" && location.id && (
        <>
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-tertiary" />
          <TsPluginTitle name={location.id} />
        </>
      )}
    </div>
  );
}

export function CapabilityCenter() {
  const cap = useCapabilities(),
    state = useStore(cap.store),
    app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    data = useStore(app.composer.store),
    market = useStore(cap.market.store),
    settingsOpen = useStore(shell.store, (s) => s.settingsOpen);
  useEffect(() => {
    cap.market.setActive(!settingsOpen && state.location.tab === "packs");
    return () => cap.market.setActive(false);
  }, [cap, settingsOpen, state.location.tab]);
  useEffect(() => {
    void cap.refresh();
  }, [cap]);
  // 当前位置指向的条目消失（卸载能力包、删除技能等）时退回上一级。
  // cap.valid 在函数体外读取技能、能力包、MCP 与市场目录，依赖要列全这些数据源，否则目录变化后不会重新判断。
  useEffect(() => {
    if (
      state.loaded &&
      !state.loading &&
      !data.loading &&
      !data.failed &&
      !cap.valid(state.location)
    )
      cap.navigate(
        drilledFromPack(state.location)
          ? data.packs.some((item) => item.id === state.location.pack)
            ? { tab: "packs", id: state.location.pack }
            : { tab: "packs" }
          : { tab: state.location.tab },
      );
  }, [
    cap,
    state.loaded,
    state.loading,
    state.location,
    state.skills,
    data.packs,
    data.servers,
    data.loading,
    data.failed,
    market.loading,
    market.catalog,
  ]);
  const location = state.location,
    skill = state.skills.find(
      (item) => item.id === location.id && item.pack === location.pack,
    ),
    server = data.servers.find(
      (item) => item.name === location.id && item.pack === location.pack,
    );
  if (location.tab === "mcp" && location.editor)
    return (
      <main
        className="relative min-h-0 flex-1 overflow-hidden"
        data-capability-center=""
      >
        <div className="cap-column flex h-full flex-col px-6 pb-10 pt-8 lg:px-8 lg:pt-10">
          <McpEditor
            key={JSON.stringify(location)}
            name={location.editor === "edit" ? location.id : undefined}
            onBack={() => shell.backFromCapabilityDetail({ tab: "mcp" })}
            onSaved={(name) => {
              app.foundation.notices.showNotice(
                "success",
                t("capabilityCenter.mcp.savedNotice", { name }),
              );
              cap.navigate({ tab: "mcp", id: name });
            }}
          />
        </div>
      </main>
    );
  const detail =
    location.tab === "plugins" && location.id ? (
      <TsPluginDetail key={location.id} name={location.id} />
    ) : location.tab === "packs" && location.id ? (
      <PackDetail key={location.id} id={location.id} />
    ) : location.tab === "skills" && skill ? (
      <SkillDetail key={skill.id} skill={skill} />
    ) : location.tab === "mcp" && server ? (
      <McpDetail
        key={JSON.stringify([server.pack, server.name])}
        server={server}
      />
    ) : null;
  return (
    <main
      className="relative min-h-0 flex-1 overflow-hidden"
      data-capability-center=""
    >
      <div className="h-full overflow-y-auto">
        {detail ? (
          // 详情没有顶部留白：吸顶标题从滚动区顶边开始。
          <div className="cap-column flex flex-col px-6 pb-14 lg:px-8">
            {detail}
          </div>
        ) : (
          <div className="cap-column flex flex-col px-6 pb-16 pt-8 lg:px-8 lg:pt-10">
            <CapabilityList tab={location.tab} />
          </div>
        )}
      </div>
    </main>
  );
}

/** 能力中心的四个分区列表。 */
export function CapabilityList({ tab }: { tab: CapabilityTab }) {
  const app = useApplication();
  const identity = useStore(app.identity, (state) =>
    state.account?.user
      ? JSON.stringify([
          state.account.user.id,
          state.account.user.activeCompanyId ?? null,
        ])
      : null,
  );
  // 搜索词只属于「当前分区 + 当前账号」：键变了旧搜索词立即失效，渲染时就是空串，不会先画一帧旧结果。
  const scope = `${tab}\n${identity}`;
  const [search, setSearch] = useState({ scope, query: "" });
  const query = search.scope === scope ? search.query : "";
  const onQuery = (value: string) => setSearch({ scope, query: value });
  if (tab === "plugins") return <TsPluginCenter query={query} onQuery={onQuery} />;
  if (tab === "packs")
    return <PluginCenter identity={identity} query={query} onQuery={onQuery} />;
  if (tab === "skills") return <SkillCenter query={query} onQuery={onQuery} />;
  return <McpCenter query={query} onQuery={onQuery} />;
}

/** 同名能力包用「来源 · 短 id」区分；手动安装的命名空间是 manual-<随机>，只取末 8 位。 */
function duplicateLabel(pack: PackEntry, packs: PackEntry[], t: Translate) {
  const name = pluginDisplayName(pack, t);
  if (packs.filter((item) => pluginDisplayName(item, t) === name).length < 2)
    return "";
  const id = pack.namespace.startsWith("manual-")
    ? pack.namespace.slice("manual-".length).slice(-8)
    : pack.namespace;
  return `${packSourceLabel(pack, t)} · ${id}`;
}

function matches(keyword: string, values: (string | undefined)[]) {
  return values.join(" ").toLowerCase().includes(keyword);
}

function filterPacks(packs: PackEntry[], keyword: string, t: Translate) {
  return keyword
    ? packs.filter((pack) =>
        matches(keyword, [
          pluginDisplayName(pack, t),
          pluginDisplayDescription(
            { ...pack, description: pack.description ?? "" },
            t,
          ),
          pack.name,
          pack.id,
          pack.developerName,
          ...pluginDisplayTags(pack),
          ...Object.values(pack.locales ?? {}).flatMap((item) => [
            item.displayName,
            item.description,
            ...(item.tags ?? []),
          ]),
        ]),
      )
    : packs;
}

const FEATURED_CATEGORY = "__featured__";
const UPDATES_CATEGORY = "__updates__";

type MarketCategory = {
  id: string;
  label: string;
  count: number;
  match(item: MarketItem): boolean;
};

function CenterEmpty({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <EmptyState
      className="py-20"
      icon={<IconBox />}
      title={title}
      description={description}
      action={action}
    />
  );
}

function CenterLoading({ label }: { label: string }) {
  return (
    <div
      role="status"
      className="flex items-center justify-center gap-2 py-20 text-sm text-muted-foreground"
    >
      <Spinner size="md" />
      {label}
    </div>
  );
}

/** 页头右侧的刷新按钮；加载中禁用并转圈。 */
function RefreshButton({
  label,
  loading,
  onRefresh,
}: {
  label: string;
  loading: boolean;
  onRefresh(): void;
}) {
  return (
    <TooltipButton
      label={label}
      size="icon"
      disabled={loading}
      onClick={onRefresh}
    >
      <IconRefresh className={cn(loading && "animate-spin")} />
    </TooltipButton>
  );
}

/** 有可用更新的能力包；compact 用于卡片底部的元信息行。 */
function UpdateButton({
  compact,
  disabled,
  onClick,
  children,
}: {
  compact?: boolean;
  disabled: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="secondary"
      size={compact ? "xs" : "sm"}
      disabled={disabled}
      onClick={onClick}
    >
      <IconCircleArrowUp />
      <span>{children}</span>
    </Button>
  );
}

/** 「来源插件」链接：跳到该技能或 MCP 所属的能力包。 */
function SourcePackLink({ pack }: { pack: PackEntry }) {
  const cap = useCapabilities(),
    { t } = useCoreMessages();
  return (
    <button
      type="button"
      className="cap-inline-link focus-ring shrink-0 rounded text-xs text-muted-foreground hover:text-foreground hover:underline"
      onClick={() => cap.navigate({ tab: "packs", id: pack.id })}
    >
      {t("capabilityCenter.sourcePlugin", { name: pluginDisplayName(pack, t) })}
    </button>
  );
}

// ───────────── 能力包中心 ─────────────

/** 能力包页头操作：刷新在前，高对比胶囊「添加」在后。 */
function PackActions() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    loading = useStore(cap.store, (s) => s.loading),
    catalogLoading = useStore(app.composer.store, (s) => s.loading),
    refresh = useRefreshPacks(),
    busy = loading || catalogLoading;
  return (
    <>
      <RefreshButton
        label={t("settings.pluginSettings.refresh")}
        loading={busy}
        onRefresh={() => void refresh(true)}
      />
      <Install />
    </>
  );
}

/** 刷新能力包与技能（市场刷新时传入 `refresh: true`，同时触发宿主后台预装与自动更新检查），读取失败给出提示。 */
function useRefreshPacks() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages();
  return async (market = false) => {
    await Promise.all([
      cap.refresh(),
      market ? cap.market.retry(true) : undefined,
    ]);
    const error =
      cap.store.getState().error ??
      app.composer.store.getState().catalogErrors.packs;
    if (error)
      app.foundation.notices.showNotice("error", capabilityError(error, t));
  };
}

function PluginCenter({
  identity,
  query,
  onQuery,
}: {
  identity: string | null;
  query: string;
  onQuery(value: string): void;
}) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    data = useStore(app.composer.store),
    market = useStore(cap.market.store),
    run = useCapabilityAction(),
    installBusy = state.busy.has("install:pack"),
    refresh = useRefreshPacks(),
    [category, setCategory] = useState("all"),
    previousIdentity = useRef(identity);
  const { installing, install, reset } = useMarketPackInstall();

  useEffect(() => {
    if (previousIdentity.current === identity) return;
    previousIdentity.current = identity;
    // 换账号后中止原账号的市场安装并重置分类筛选。
    reset();
    setCategory("all");
  }, [identity, reset]);

  const keyword = query.trim().toLowerCase(),
    packs = data.packs,
    visiblePacks = filterPacks(packs, keyword, t),
    catalog = market.catalog,
    allMarket = (catalog?.packs ?? []).map((entry) =>
      resolveMarketItem(entry, packs, installing),
    );

  // 为已安装能力包建立市场条目索引（仅市场托管包支持更新与已撤回标注；按名索引仅用于图标与分类补全）。
  const marketByPackId = new Map<string, MarketItem>();
  const marketByPackName = new Map<string, PackMarketEntry>();
  const updateByPackId = new Map<string, MarketItem>();
  for (const item of allMarket) {
    marketByPackName.set(item.entry.name, item.entry);
    if (item.installed && item.entry.managedByMarket) {
      marketByPackId.set(item.installed.id, item);
      if (item.status === "updateAvailable") {
        updateByPackId.set(item.installed.id, item);
      }
    }
  }

  const enabledPackCount = packs.filter((pack) => pack.enabled).length;
  const featuredCount = allMarket.filter((item) => item.entry.featured).length;
  const updateCount = updateByPackId.size;

  // 市场分类筛选条：精选与可更新是跨分类的虚拟分类置前，其余遵循服务端分类顺序，未声明的归入「其他」。
  // 每个分类自带判定函数，选项与筛选共用同一份。
  const categoryOptions: MarketCategory[] = [
    {
      id: "all",
      label: t("settings.pluginSettings.marketplace.allCategories"),
      count: allMarket.length,
      match: () => true,
    },
  ];
  if (featuredCount > 0) {
    categoryOptions.push({
      id: FEATURED_CATEGORY,
      label: t("capabilityCenter.packs.filterFeatured"),
      count: featuredCount,
      match: (item) => Boolean(item.entry.featured),
    });
  }
  if (updateCount > 0) {
    categoryOptions.push({
      id: UPDATES_CATEGORY,
      label: t("capabilityCenter.packs.filterUpdates"),
      count: updateCount,
      match: (item) => item.status === "updateAvailable",
    });
  }
  const byCategory = new Map<string, MarketItem[]>();
  for (const item of allMarket) {
    const id = item.entry.category || "other";
    byCategory.set(id, [...(byCategory.get(id) ?? []), item]);
  }
  const addCategory = (id: string, label: string) =>
    categoryOptions.push({
      id,
      label,
      count: byCategory.get(id)?.length ?? 0,
      match: (item) => (item.entry.category || "other") === id,
    });
  const declared = new Set<string>();
  for (const cat of catalog?.categories ?? []) {
    if (cat.id === "all" || !byCategory.get(cat.id)?.length) continue;
    addCategory(cat.id, categoryDisplayName(cat, t));
    declared.add(cat.id);
  }
  for (const id of byCategory.keys()) {
    if (declared.has(id)) continue;
    addCategory(
      id,
      id === "other"
        ? t("settings.pluginSettings.marketplace.categories.other")
        : categoryDisplayName({ id, name: id }, t),
    );
  }
  const activeCategory =
    categoryOptions.find((opt) => opt.id === category) ?? categoryOptions[0];

  const filteredMarket = allMarket.filter((item) => {
    if (!activeCategory.match(item)) return false;
    if (!keyword) return true;
    return matches(keyword, [
      pluginDisplayName(item.entry, t),
      pluginDisplayDescription(item.entry, t),
      ...pluginDisplayTags(item.entry),
      item.entry.name,
      item.entry.author,
      ...Object.values(item.entry.locales ?? {}).flatMap((loc) => [
        loc.displayName,
        loc.description,
        ...(loc.tags ?? []),
      ]),
    ]);
  });

  const errorMessage = t(
      `settings.pluginSettings.marketplace.errors.${marketplaceErrorCode(market.error)}`,
    ),
    errorDetail = market.error
      ? market.error instanceof Error
        ? market.error.message
        : String(market.error)
      : "";

  const openMarketDetail = (item: MarketItem) =>
    cap.navigate({
      tab: "packs",
      id: item.installed ? item.installed.id : item.entry.name,
    });

  return (
    <>
      <PageHeading
        title={t("settings.pluginSettings.title")}
        description={t("settings.pluginSettings.subtitle")}
        titleSuffix={
          packs.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {t("settings.pluginSettings.enabledSummary", {
                enabled: enabledPackCount,
                total: packs.length,
              })}
              {updateCount > 0 && (
                <>
                  {" · "}
                  <span className="cap-accent-text font-medium">
                    {t("settings.pluginSettings.availableUpdates", {
                      count: updateCount,
                    })}
                  </span>
                </>
              )}
            </span>
          )
        }
        actions={<PackActions />}
      />

      <CapabilitySearch
        className="mt-6"
        value={query}
        placeholder={t("settings.pluginSettings.searchPlugins")}
        onChange={onQuery}
      />

      {/* 已安装能力包：2 列纯白网格卡，顶部标题对齐右侧开关，底部元信息行右端承接紧凑更新胶囊 */}
      <section className="mt-6">
        <SectionTitle
          title={t("settings.pluginSettings.installed")}
          count={visiblePacks.length}
        />
        <ErrorText error={data.catalogErrors.packs} className="mt-3" />
        {packs.length > 0 ? (
          visiblePacks.length > 0 ? (
            <div className="cap-grid mt-2.5">
              {visiblePacks.map((pack) => {
                const name = pluginDisplayName(pack, t),
                  description =
                    pluginDisplayDescription(
                      { ...pack, description: pack.description ?? "" },
                      t,
                    ) || t("settings.pluginSettings.detail.noDescription"),
                  problem = packErrorText(pack, t),
                  duplicate = duplicateLabel(pack, packs, t),
                  packSkillCount = state.skills.filter(
                    (s) => s.pack === pack.id,
                  ).length,
                  packMcpCount = data.servers.filter(
                    (s) => s.pack === pack.id,
                  ).length,
                  marketItem = marketByPackId.get(pack.id),
                  updateItem = updateByPackId.get(pack.id),
                  packBusy = state.busy.has(`pack:${pack.id}`);
                const metaParts = [
                  packSkillCount > 0
                    ? t("settings.pluginSettings.marketplace.skillsBadge", {
                        count: packSkillCount,
                      })
                    : "",
                  packMcpCount > 0
                    ? t("settings.pluginSettings.marketplace.mcpBadge", {
                        count: packMcpCount,
                      })
                    : "",
                  pack.builtin ? t("settings.pluginSettings.sourceBuiltin") : "",
                  duplicate,
                ].filter(Boolean);
                return (
                  <CapabilityHoverCard
                    key={pack.id}
                    title={name}
                    badge={
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        v{pack.version}
                      </span>
                    }
                    description={problem || description}
                    descriptionTone={problem ? "destructive" : "muted"}
                    meta={[
                      ...metaParts,
                      pack.developerName,
                      updateItem?.entry.targetVersion
                        ? t("capabilityCenter.packs.updateToVersion", {
                            version: updateItem.entry.targetVersion,
                          })
                        : undefined,
                    ]}
                  >
                    <div
                      {...linkProps(
                        t("capabilityCenter.packs.viewDetails", { name }),
                        () => cap.navigate({ tab: "packs", id: pack.id }),
                      )}
                      className="cap-pack-cell focus-ring group"
                    >
                      <div className="cap-pack-cell-top">
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <div className="relative shrink-0">
                            <Glyph
                              plugin={resolvePackGlyphSource(
                                pack,
                                marketItem?.entry ?? marketByPackName.get(pack.name),
                              )}
                              className={cn(
                                "size-10 rounded-xl",
                                !pack.enabled && "opacity-50",
                              )}
                            />
                            {problem && (
                              <StatusDot
                                tone="danger"
                                className="absolute -end-0.5 -top-0.5 ring-2 ring-card"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-baseline gap-1.5">
                              <span className="cap-row-title truncate">{name}</span>
                              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                                v{pack.version}
                              </span>
                              {marketItem?.entry.installedWithdrawn && (
                                <StatusBadge tone="warning">
                                  {t("capabilityCenter.packs.withdrawn")}
                                </StatusBadge>
                              )}
                            </div>
                            {problem ? (
                              <p className="mt-0.5 line-clamp-1 text-xs text-destructive">
                                {problem}
                              </p>
                            ) : (
                              <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                                {description}
                              </p>
                            )}
                          </div>
                        </div>
                        <Stop>
                          <Switch
                            checked={pack.enabled}
                            disabled={!!problem || packBusy}
                            aria-label={t(
                              pack.enabled
                                ? "settings.disableItem"
                                : "settings.enableItem",
                              { name },
                            )}
                            onCheckedChange={(value) =>
                              void run(
                                () => cap.setPackEnabled(pack.id, value),
                                t(
                                  value
                                    ? "settings.pluginSettings.enabledNotice"
                                    : "settings.pluginSettings.disabledNotice",
                                  { name },
                                ),
                              )
                            }
                          />
                        </Stop>
                      </div>
                      {(metaParts.length > 0 || updateItem) && (
                        <div className="cap-pack-cell-foot">
                          <span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground">
                            {metaParts.join(" · ")}
                          </span>
                          {updateItem && (
                            <Stop>
                              <UpdateButton
                                compact
                                disabled={installBusy}
                                onClick={() =>
                                  void install(updateItem.entry, true)
                                }
                              >
                                {updateItem.entry.targetVersion
                                  ? t("capabilityCenter.packs.updateToVersion", {
                                      version: updateItem.entry.targetVersion,
                                    })
                                  : t("settings.pluginSettings.marketplace.update")}
                              </UpdateButton>
                            </Stop>
                          )}
                        </div>
                      )}
                    </div>
                  </CapabilityHoverCard>
                );
              })}
            </div>
          ) : (
            <div className="cap-empty-box mt-2.5 p-6 text-center text-xs text-muted-foreground">
              {t("capabilityCenter.packs.searchNoMatches")}
            </div>
          )
        ) : (
          !data.loading &&
          !data.catalogErrors.packs && (
            <div className="cap-empty-box mt-2.5 p-6 text-center text-xs text-muted-foreground">
              {t("settings.pluginSettings.empty")}
            </div>
          )
        )}
      </section>

      {/* 探索能力包市场：去掉多余水平分割线，全胶囊分类筛选条 + 2 列纯白网格卡 */}
      <section className="mt-7">
        <div className="space-y-2.5">
          <h2 className="cap-section-title">
            {t("capabilityCenter.packs.marketTitle")}
          </h2>
          {categoryOptions.length > 1 && (
            <FilterPills
              items={categoryOptions}
              value={activeCategory.id}
              onChange={setCategory}
              label={t("settings.pluginSettings.marketplace.title")}
            />
          )}
        </div>

        <div className="mt-3">
          {market.error ? (
            <Notice
              tone="danger"
              title={t("settings.pluginSettings.marketplace.loadError")}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void refresh(true)}
                >
                  {t("common.retry")}
                </Button>
              }
            >
              {errorMessage}
              {errorDetail && errorDetail !== errorMessage && (
                <div className="mt-1 select-all break-all font-mono">
                  {errorDetail}
                </div>
              )}
            </Notice>
          ) : market.loading ? (
            <div className="cap-grid">
              {[0, 1, 2, 3].map((row) => (
                <div key={row} className="cap-grid-cell">
                  <Skeleton className="size-10 shrink-0 rounded-xl" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton className="h-3.5 w-1/2" />
                    <Skeleton className="h-3 w-3/4" />
                  </div>
                  <Skeleton className="h-7 w-14 shrink-0 rounded-full" />
                </div>
              ))}
            </div>
          ) : !catalog?.packs.length ? (
            <CenterEmpty
              title={t("settings.pluginSettings.marketplace.emptyTitle")}
              description={t(
                "settings.pluginSettings.marketplace.emptyDescription",
              )}
            />
          ) : filteredMarket.length === 0 ? (
            <CenterEmpty
              title={t("settings.pluginSettings.marketplace.noMatches")}
              description={t("settings.pluginSettings.marketplace.noMatchesHint")}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onQuery("");
                    setCategory("all");
                  }}
                >
                  {t("settings.pluginSettings.marketplace.resetFilter")}
                </Button>
              }
            />
          ) : (
            <div className="cap-grid">
              {filteredMarket.map((item) => (
                <MarketRow
                  key={item.entry.name}
                  item={item}
                  disabled={installBusy}
                  onOpen={() => openMarketDetail(item)}
                  onInstall={(entry) => void install(entry, false)}
                  onUpdate={(entry) => void install(entry, true)}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

function MarketRow({
  item,
  disabled,
  onOpen,
  onInstall,
  onUpdate,
}: {
  item: MarketItem;
  disabled: boolean;
  onOpen(): void;
  onInstall(entry: PackMarketEntry): void;
  onUpdate(entry: PackMarketEntry): void;
}) {
  const { t } = useCoreMessages(),
    { entry, status } = item,
    name = pluginDisplayName(entry, t),
    description = pluginDisplayDescription(entry, t),
    caps = marketDisplayVersion(entry)?.capabilities;
  const metaParts = [
    caps?.skills
      ? t("settings.pluginSettings.marketplace.skillsBadge", {
          count: caps.skills,
        })
      : "",
    caps?.mcpServers
      ? t("settings.pluginSettings.marketplace.mcpBadge", {
          count: caps.mcpServers,
        })
      : "",
    entry.author || "",
  ].filter(Boolean);

  const displayVersion = marketDisplayVersion(entry)?.version;

  return (
    <CapabilityHoverCard
      title={name}
      badge={
        displayVersion ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            v{displayVersion}
          </span>
        ) : undefined
      }
      description={
        description || t("settings.pluginSettings.marketplace.noDescription")
      }
      meta={[
        ...metaParts,
        entry.featured ? t("capabilityCenter.packs.filterFeatured") : undefined,
      ]}
    >
      <div
        {...linkProps(t("capabilityCenter.packs.viewDetails", { name }), onOpen)}
        className="cap-grid-cell focus-ring group"
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Glyph plugin={entry} className="size-10 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-1.5">
              <span className="cap-row-title truncate">{name}</span>
              {entry.featured && (
                <span className="cap-accent-text shrink-0 text-xs font-medium">
                  {t("capabilityCenter.packs.filterFeatured")}
                </span>
              )}
              {entry.installedWithdrawn && (
                <StatusBadge tone="warning">
                  {t("capabilityCenter.packs.withdrawn")}
                </StatusBadge>
              )}
              {entry.installedScope === "manual" && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("capabilityCenter.packs.installedManual")}
                </span>
              )}
              {entry.installedScope === "builtin" && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("settings.pluginSettings.sourceBuiltin")}
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {description ||
                t("settings.pluginSettings.marketplace.noDescription")}
            </p>
            {metaParts.length > 0 && (
              <p className="mt-0.5 truncate text-xs tabular-nums text-muted-foreground">
                {metaParts.join(" · ")}
              </p>
            )}
          </div>
        </div>
        <Stop>
          <div className="shrink-0">
            {status === "installing" ? (
              <Button variant="secondary" size="sm" disabled>
                <Spinner />
                {t("settings.pluginSettings.marketplace.installing")}
              </Button>
            ) : status === "updateAvailable" ? (
              <UpdateButton disabled={disabled} onClick={() => onUpdate(entry)}>
                {t("settings.pluginSettings.marketplace.update")}
              </UpdateButton>
            ) : status === "installed" ? (
              <Button variant="outline" size="sm" onClick={onOpen}>
                {t("capabilityCenter.packs.manage")}
              </Button>
            ) : status === "incompatible" ? (
              <Button variant="secondary" size="sm" disabled>
                {t("capabilityCenter.packs.updateAppRequired")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => onInstall(entry)}
              >
                {t("settings.pluginSettings.marketplace.install")}
              </Button>
            )}
          </div>
        </Stop>
      </div>
    </CapabilityHoverCard>
  );
}

// ───────────── 技能中心 ─────────────

type SkillFilter = "all" | "user" | "repo" | "pack" | "system" | "plugin";

function SkillCenter({
  query,
  onQuery,
}: {
  query: string;
  onQuery(value: string): void;
}) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    [scopeFilter, setScopeFilter] = useState<SkillFilter>("all"),
    [issuesOpen, setIssuesOpen] = useState(false);

  const packMap = new Map(packs.map((pack) => [pack.id, pack]));
  const allSkills = state.skills;
  const activeCount = allSkills.filter((skill) => {
    if (!skill.enabled || skill.shadowedBy) return false;
    if (skill.pack && !packMap.get(skill.pack)?.enabled) return false;
    return true;
  }).length;

  const scopeOf = (skill: SkillEntry): Exclude<SkillFilter, "all"> => {
    if (skill.pack || skill.scope === "pack") return "pack";
    if (skill.scope === "repo") return "repo";
    if (skill.scope === "system") return "system";
    if (skill.scope === "plugin") return "plugin";
    return "user";
  };

  const scopeCounts = new Map<Exclude<SkillFilter, "all">, number>();
  for (const skill of allSkills) {
    const scope = scopeOf(skill);
    scopeCounts.set(scope, (scopeCounts.get(scope) ?? 0) + 1);
  }

  const filterOrder: readonly Exclude<SkillFilter, "all">[] = [
    "user",
    "repo",
    "pack",
    "system",
    "plugin",
  ];
  const filterItems: { id: SkillFilter; label: string; count: number }[] = [
    {
      id: "all",
      label: t("capabilityCenter.skills.filters.all"),
      count: allSkills.length,
    },
    ...filterOrder
      .filter((scope) => (scopeCounts.get(scope) ?? 0) > 0)
      .map((scope) => ({
        id: scope,
        label: t(`capabilityCenter.skills.filters.${scope}`),
        count: scopeCounts.get(scope) ?? 0,
      })),
  ];
  const activeFilter: SkillFilter = filterItems.some(
    (item) => item.id === scopeFilter,
  )
    ? scopeFilter
    : "all";

  const keyword = query.trim().toLowerCase(),
    filteredSkills = allSkills.filter((skill) => {
      if (activeFilter !== "all" && scopeOf(skill) !== activeFilter)
        return false;
      if (!keyword) return true;
      const parentPack = skill.pack ? packMap.get(skill.pack) : undefined;
      return matches(keyword, [
        skillDisplayName(skillView(skill), t),
        skillDisplayDescription(skillView(skill), t),
        skill.name,
        `/${skill.name}`,
        skill.description,
        skill.shortDescription,
        parentPack ? pluginDisplayName(parentPack, t) : undefined,
      ]);
    });

  return (
    <>
      <PageHeading
        title={t("capabilityCenter.skills.title")}
        description={t("capabilityCenter.skills.description")}
        titleSuffix={
          allSkills.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {t("capabilityCenter.skills.activeSummary", {
                active: activeCount,
                total: allSkills.length,
              })}
            </span>
          )
        }
        actions={
          <>
            <RefreshButton
              label={t("settings.refreshSkills")}
              loading={state.loading}
              onRefresh={() => void run(() => cap.refresh())}
            />
            <Install skill />
          </>
        }
      />

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
        <CapabilitySearch
          className="flex-1"
          value={query}
          placeholder={t("capabilityCenter.skills.search")}
          onChange={onQuery}
        />
        {filterItems.length > 2 && (
          <FilterPills
            className="shrink-0"
            items={filterItems}
            value={activeFilter}
            onChange={setScopeFilter}
            label={t("capabilityCenter.skills.title")}
          />
        )}
      </div>

      <ErrorText error={state.error} className="mt-3" />

      {/* 解析失败的 SKILL.md 提到搜索栏下方作为可折叠告警条，第一时间暴露问题 */}
      {!!state.issues.length && (
        <Notice
          tone="warning"
          className="mt-4"
          title={t("capabilityCenter.skills.issuesBanner", {
            count: state.issues.length,
          })}
          action={
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={issuesOpen}
              onClick={() => setIssuesOpen(!issuesOpen)}
            >
              {t(
                issuesOpen
                  ? "capabilityCenter.skills.hideIssues"
                  : "capabilityCenter.skills.showIssues",
              )}
              <IconChevronDown className={cn(issuesOpen && "rotate-180")} />
            </Button>
          }
        >
          {issuesOpen && (
            <div className="space-y-2">
              {state.issues.map((issue, i) => (
                <div key={`${issue.path}:${issue.code}:${i}`}>
                  <div className="font-medium text-foreground">
                    {t(skillIssueKey(issue.code))}
                  </div>
                  <div className="mt-0.5 break-all font-mono">
                    {issue.path}
                    {issue.detail ? ` — ${issue.detail}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Notice>
      )}

      {state.loading && !allSkills.length ? (
        <CenterLoading label={t("capabilityCenter.loading")} />
      ) : !allSkills.length ? (
        <CenterEmpty
          title={t("capabilityCenter.skills.empty")}
          description={t("capabilityCenter.skills.emptyDescription")}
        />
      ) : (
        <section className="mt-5">
          {filteredSkills.length ? (
            <div className="settings-card">
              {filteredSkills.map((skill) => (
                <SkillCenterRow
                  key={skill.id}
                  skill={skill}
                  parentPack={skill.pack ? packMap.get(skill.pack) : undefined}
                  busy={state.busy.has(`skill:${skill.id}`)}
                  onToggle={(value) =>
                    void run(() => cap.setSkillEnabled(skill.id, value))
                  }
                />
              ))}
            </div>
          ) : (
            <div className="cap-empty-box py-14 text-center text-xs text-muted-foreground">
              {t("capabilityCenter.skills.filterEmpty")}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function SkillCenterRow({
  skill,
  parentPack,
  busy,
  onToggle,
}: {
  skill: SkillEntry;
  parentPack?: PackEntry;
  busy: boolean;
  onToggle(value: boolean): void;
}) {
  const { t } = useCoreMessages(),
    cap = useCapabilities(),
    app = useApplication(),
    name = skillDisplayName(skillView(skill), t),
    description =
      skillDisplayDescription(skillView(skill), t) ||
      t("capabilityCenter.skills.noDescription"),
    parentDisabled = Boolean(parentPack && !parentPack.enabled);

  async function copyCommand() {
    try {
      await app.content.copy(`/${skill.name}`);
      app.foundation.notices.showNotice(
        "success",
        t("capabilityCenter.skills.commandCopied", { name: skill.name }),
      );
    } catch {
      // 剪贴板不可用时静默忽略。
    }
  }

  return (
    <CapabilityHoverCard
      title={name}
      badge={
        skill.userInvocable ? (
          <span className="cap-code-chip">/{skill.name}</span>
        ) : undefined
      }
      description={description}
      meta={[
        parentPack
          ? t("capabilityCenter.sourcePlugin", {
              name: pluginDisplayName(parentPack, t),
            })
          : skillScopeLabel(skill.scope, t),
        parentDisabled
          ? t("capabilityCenter.skills.parentPackDisabled")
          : undefined,
      ]}
    >
      <div
        {...linkProps(t("capabilityCenter.skills.viewDetails", { name }), () =>
          cap.navigate({
            tab: "skills",
            id: skill.id,
            pack: skill.pack,
            fromPack: false,
          }),
        )}
        className={cn(
          "cap-row focus-ring group",
          parentDisabled && "opacity-50",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cap-row-title truncate">{name}</span>
            {skill.userInvocable && (
              <Stop>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className="cap-code-chip focus-ring"
                      aria-label={t("capabilityCenter.skills.copyCommand", {
                        name: skill.name,
                      })}
                      onClick={() => void copyCommand()}
                    >
                      /{skill.name}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {t("capabilityCenter.skills.copyCommand", {
                      name: skill.name,
                    })}
                  </TooltipContent>
                </Tooltip>
              </Stop>
            )}
            {parentPack ? (
              <Stop>
                <SourcePackLink pack={parentPack} />
              </Stop>
            ) : (
              <span className="shrink-0 text-xs text-muted-foreground">
                {skillScopeLabel(skill.scope, t)}
              </span>
            )}
            {skill.shadowedBy && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <StatusBadge tone="warning">
                      {t("capabilityCenter.skills.shadowed")}
                    </StatusBadge>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-sm break-all">
                  {t("capabilityCenter.skills.shadowedBy", {
                    path: skill.shadowedBy,
                  })}
                </TooltipContent>
              </Tooltip>
            )}
            {parentDisabled && (
              <StatusBadge tone="neutral">
                {t("capabilityCenter.skills.parentPackDisabled")}
              </StatusBadge>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
            {description}
          </p>
        </div>
        <Stop>
          <Switch
            checked={skill.enabled && !parentDisabled}
            disabled={parentDisabled || busy}
            aria-label={t(
              skill.enabled ? "settings.disableItem" : "settings.enableItem",
              { name },
            )}
            onCheckedChange={onToggle}
          />
        </Stop>
      </div>
    </CapabilityHoverCard>
  );
}

// ───────────── MCP 中心 ─────────────

type McpFilter = "all" | "ready" | "attention" | "standalone" | "pack";

function McpCenter({
  query,
  onQuery,
}: {
  query: string;
  onQuery(value: string): void;
}) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    data = useStore(app.composer.store),
    run = useCapabilityAction(),
    [filter, setFilter] = useState<McpFilter>("all");

  const packMap = new Map(data.packs.map((pack) => [pack.id, pack]));
  // 包含独立配置与能力包自带的 MCP；插件内部登记的 provider 服务器仍由对应插件展示。
  const rows = data.servers.filter((server) => !server.provider),
    reloading = data.loading || state.busy.has("reload:mcp");

  const readyCount = rows.filter((server) => server.state === "ready").length,
    attentionCount = rows.filter((server) => server.state === "failed").length,
    standaloneCount = rows.filter((server) => !server.pack).length,
    packCount = rows.filter((server) => Boolean(server.pack)).length,
    totalTools = rows
      .filter((server) => server.state === "ready")
      .reduce((sum, server) => sum + server.tools.length, 0);

  const filterItems: { id: McpFilter; label: string; count: number }[] = [
    {
      id: "all",
      label: t("capabilityCenter.mcp.filters.all"),
      count: rows.length,
    },
    ...(readyCount > 0
      ? [
          {
            id: "ready" as const,
            label: t("capabilityCenter.mcp.filters.ready"),
            count: readyCount,
          },
        ]
      : []),
    ...(attentionCount > 0
      ? [
          {
            id: "attention" as const,
            label: t("capabilityCenter.mcp.filters.attention"),
            count: attentionCount,
          },
        ]
      : []),
    ...(standaloneCount > 0 && packCount > 0
      ? [
          {
            id: "standalone" as const,
            label: t("capabilityCenter.mcp.filters.standalone"),
            count: standaloneCount,
          },
          {
            id: "pack" as const,
            label: t("capabilityCenter.mcp.filters.pack"),
            count: packCount,
          },
        ]
      : []),
  ];
  const activeFilter: McpFilter = filterItems.some((item) => item.id === filter)
    ? filter
    : "all";

  const keyword = query.trim().toLowerCase(),
    servers = rows.filter((server) => {
      if (activeFilter === "ready" && server.state !== "ready") return false;
      if (activeFilter === "attention" && server.state !== "failed")
        return false;
      if (activeFilter === "standalone" && server.pack) return false;
      if (activeFilter === "pack" && !server.pack) return false;
      if (!keyword) return true;
      const parentPack = server.pack ? packMap.get(server.pack) : undefined;
      return matches(keyword, [
        server.serverInfo?.title,
        server.serverInfo?.description,
        server.name,
        configSummary(server.config),
        parentPack ? pluginDisplayName(parentPack, t) : undefined,
        ...server.tools.map((tool) => `${tool.name} ${tool.title ?? ""}`),
      ]);
    });

  return (
    <>
      <PageHeading
        title={t("capabilityCenter.mcp.title")}
        description={t("capabilityCenter.mcp.description")}
        titleSuffix={
          rows.length > 0 && (
            <span className="text-xs text-muted-foreground">
              <span className="text-success">
                {t("capabilityCenter.mcp.healthReady", { count: readyCount })}
              </span>
              {attentionCount > 0 && (
                <>
                  {" · "}
                  <span className="text-destructive">
                    {t("capabilityCenter.mcp.healthAttention", {
                      count: attentionCount,
                    })}
                  </span>
                </>
              )}
              {" · "}
              <span>
                {t("capabilityCenter.mcp.healthTools", { count: totalTools })}
              </span>
            </span>
          )
        }
        actions={
          <>
            <RefreshButton
              label={t("settings.reloadMcp")}
              loading={reloading}
              onRefresh={() => void run(() => cap.reloadMcp())}
            />
            <Button
              aria-label={t("capabilityCenter.mcp.add")}
              onClick={() => cap.navigate({ tab: "mcp", editor: "new" })}
            >
              <IconPlus />
              {t("capabilityCenter.mcp.add")}
            </Button>
          </>
        }
      />

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
        <CapabilitySearch
          className="flex-1"
          value={query}
          placeholder={t("capabilityCenter.mcp.search")}
          onChange={onQuery}
        />
        {filterItems.length > 1 && (
          <FilterPills
            className="shrink-0"
            items={filterItems}
            value={activeFilter}
            onChange={setFilter}
            label={t("capabilityCenter.mcp.title")}
          />
        )}
      </div>

      <ErrorText error={data.catalogErrors.servers} className="mt-3" />

      {data.loading && !rows.length ? (
        <CenterLoading label={t("capabilityCenter.loading")} />
      ) : !rows.length ? (
        <CenterEmpty
          title={t("capabilityCenter.mcp.empty")}
          description={t("capabilityCenter.mcp.emptyDescription")}
        />
      ) : (
        <section className="mt-5">
          {servers.length ? (
            <div className="settings-card">
              {servers.map((server) => (
                <McpCenterRow
                  key={JSON.stringify([server.pack ?? null, server.name])}
                  server={server}
                  parentPack={server.pack ? packMap.get(server.pack) : undefined}
                  busy={state.busy.has(mcpKey(server.name, server.pack))}
                  retrying={reloading}
                  oauthPending={!!state.oauth[server.name]?.pending}
                />
              ))}
            </div>
          ) : (
            <div className="cap-empty-box py-14 text-center text-xs text-muted-foreground">
              {t("capabilityCenter.mcp.filterEmpty")}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function McpCenterRow({
  server,
  parentPack,
  busy,
  retrying,
  oauthPending,
}: {
  server: McpServerEntry;
  parentPack?: PackEntry;
  busy: boolean;
  retrying: boolean;
  oauthPending: boolean;
}) {
  const cap = useCapabilities(),
    { t } = useCoreMessages(),
    run = useCapabilityAction(),
    title = serverTitle(server),
    enabled = server.config.enabled !== false,
    parentDisabled = Boolean(parentPack && !parentPack.enabled),
    status = mcpStatusDisplay(server, t),
    transport = server.config.url !== undefined ? "HTTP" : "STDIO",
    toolCount =
      server.state === "ready"
        ? t("capabilityCenter.mcp.toolCount", { count: server.tools.length })
        : undefined,
    summary =
      server.serverInfo?.description ||
      configSummary(server.config) ||
      server.name,
    firstErrorLine = server.error?.split(/\r?\n/, 1)[0] ?? "";

  return (
    <CapabilityHoverCard
      title={title}
      badge={<Badge tone={status.tone}>{status.label}</Badge>}
      description={
        server.state === "failed" && server.error ? server.error : summary
      }
      descriptionTone={
        server.state === "failed" && server.error
          ? status.needsLogin
            ? "warning"
            : "destructive"
          : "muted"
      }
      meta={[
        transport,
        toolCount,
        parentPack
          ? t("capabilityCenter.sourcePlugin", {
              name: pluginDisplayName(parentPack, t),
            })
          : undefined,
        configSummary(server.config),
      ]}
    >
      <div
        {...linkProps(t("settings.mcp.viewDetails", { name: title }), () =>
          cap.navigate({
            tab: "mcp",
            id: server.name,
            pack: server.pack,
            fromPack: false,
          }),
        )}
        className={cn(
          "cap-row focus-ring group",
          parentDisabled && "opacity-50",
        )}
      >
        <StatusDot tone={status.tone} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cap-row-title truncate">{title}</span>
            {/* 常规就绪态用左侧状态点与安静元信息表达，仅异常或待处理状态保留克制语义徽章，消除行内标签堆叠。 */}
            {server.state !== "ready" && enabled && !parentDisabled && (
              <Badge tone={status.tone}>{status.label}</Badge>
            )}
            <span className="text-xs tabular-nums text-muted-foreground">
              {[transport, toolCount].filter(Boolean).join(" · ")}
            </span>
            {parentPack && (
              <Stop>
                <SourcePackLink pack={parentPack} />
              </Stop>
            )}
            {parentDisabled && (
              <StatusBadge tone="neutral">
                {t("capabilityCenter.skills.parentPackDisabled")}
              </StatusBadge>
            )}
          </div>
          <p
            className={cn(
              "mt-0.5 truncate text-xs leading-5",
              server.state === "failed" && firstErrorLine
                ? status.needsLogin
                  ? "text-warning"
                  : "text-destructive"
                : "text-muted-foreground",
            )}
          >
            {server.state === "failed" && firstErrorLine
              ? firstErrorLine
              : summary}
          </p>
        </div>
        <Stop>
          <div className="flex shrink-0 items-center gap-2">
            {enabled && !parentDisabled && server.state === "failed" && (
              status.needsLogin ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={oauthPending}
                  onClick={() => void run(() => cap.login(server.name))}
                >
                  {oauthPending ? <Spinner /> : <IconKey />}
                  {t("capabilityCenter.mcp.loginAction")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={retrying}
                  onClick={() => void run(() => cap.reloadMcp())}
                >
                  <IconRefresh className={cn(retrying && "animate-spin")} />
                  {t("capabilityCenter.mcp.retry")}
                </Button>
              )
            )}
            {!server.pack && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={t("common.edit")}
                onClick={() =>
                  cap.navigate({
                    tab: "mcp",
                    id: server.name,
                    editor: "edit",
                  })
                }
              >
                <IconPencil />
                {t("capabilityCenter.mcp.editAction")}
              </Button>
            )}
            <Switch
              checked={enabled && !parentDisabled}
              disabled={parentDisabled || busy}
              aria-label={t(
                enabled ? "settings.disableItem" : "settings.enableItem",
                { name: title },
              )}
              onCheckedChange={(value) =>
                void run(
                  () => cap.setMcpEnabled(server.name, value, server.pack),
                  t(
                    value
                      ? "capabilityCenter.mcp.enabledNotice"
                      : "capabilityCenter.mcp.disabledNotice",
                    { name: server.pack ? server.name : title },
                  ),
                )
              }
            />
          </div>
        </Stop>
      </div>
    </CapabilityHoverCard>
  );
}
