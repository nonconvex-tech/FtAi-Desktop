import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconBox,
  IconChevronDown,
  IconChevronRight,
  IconCircleArrowUp,
  IconKey,
  IconLoader2,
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
  type CapabilityTab,
} from "@/stores/react/capabilities";
import {
  configSummary,
  serverTitle,
} from "../../app/mcp/mcp-presentation";
import { Button } from "../ui/Button";
import { Switch } from "../ui/Switch";
import { PageHeading } from "../ui/PageHeading";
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
    // 仅从能力包详情下钻到技能/MCP 时归属「能力包」面包屑；从技能/MCP 列表点开时停留在原分区。
    showPackCrumb = Boolean(location.pack && location.fromPack !== false),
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
        ? skillDisplayName({ ...skill, pluginId: skill.pack }, t)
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
              "cap-toolbar-tab window-no-drag cursor-pointer",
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
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-muted-foreground/40" />
          <button
            type="button"
            className="window-no-drag min-w-0 truncate rounded-md px-1 py-0.5 text-foreground/80 hover:bg-accent/60 hover:text-foreground"
            onClick={() => cap.navigate({ tab: "packs", id: location.pack })}
          >
            {parent ? pluginDisplayName(parent, t) : location.pack}
          </button>
        </>
      )}
      {name && (
        <>
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-muted-foreground/40" />
          <span className="truncate text-foreground/80">{name}</span>
        </>
      )}
      {location.tab === "plugins" && location.id && (
        <>
          <IconChevronRight className="mx-2 size-3.5 shrink-0 text-muted-foreground/40" />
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
  useEffect(() => {
    if (
      state.loaded &&
      !state.loading &&
      !data.loading &&
      !data.failed &&
      !cap.valid(state.location)
    )
      cap.navigate(
        state.location.pack &&
          state.location.fromPack !== false &&
          data.packs.some((item) => item.id === state.location.pack)
          ? { tab: "packs", id: state.location.pack }
          : {
              tab:
                state.location.pack && state.location.fromPack !== false
                  ? "packs"
                  : state.location.tab,
            },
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
  const app = useApplication(),
    [query, setQuery] = useState("");
  const identity = useStore(app.identity, (state) =>
    state.account?.user
      ? JSON.stringify([
          state.account.user.id,
          state.account.user.activeCompanyId ?? null,
        ])
      : null,
  );
  const previousIdentity = useRef(identity);
  useEffect(() => {
    setQuery("");
  }, [tab]);
  useEffect(() => {
    if (previousIdentity.current === identity) return;
    previousIdentity.current = identity;
    setQuery("");
  }, [identity]);
  if (tab === "plugins")
    return <TsPluginCenter query={query} onQuery={setQuery} />;
  if (tab === "packs")
    return (
      <PluginCenter identity={identity} query={query} onQuery={setQuery} />
    );
  if (tab === "skills") return <SkillCenter query={query} onQuery={setQuery} />;
  return <McpCenter query={query} onQuery={setQuery} />;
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

function CenterEmpty({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center py-20 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl bg-accent/70">
        <IconBox className="size-6 text-muted-foreground" />
      </div>
      <div className="mt-4 text-sm font-medium">{title}</div>
      <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">
        {description}
      </p>
    </div>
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
      <TooltipButton
        label={t("settings.pluginSettings.refresh")}
        size="icon"
        className="size-8.5 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
        disabled={busy}
        onClick={() => void refresh(true)}
      >
        <IconRefresh className={cn("size-4", busy && "animate-spin")} />
      </TooltipButton>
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

  // 统计市场分类供筛选标签条使用（精选与可更新作为跨分类虚拟标签置前，其余遵循服务端分类顺序，未声明的归入「其他」）。
  const categoryOptions: { id: string; label: string; count?: number }[] = [
    {
      id: "all",
      label: t("settings.pluginSettings.marketplace.allCategories"),
      count: allMarket.length,
    },
  ];
  if (featuredCount > 0) {
    categoryOptions.push({
      id: "__featured__",
      label: t("capabilityCenter.packs.filterFeatured"),
      count: featuredCount,
    });
  }
  if (updateCount > 0) {
    categoryOptions.push({
      id: "__updates__",
      label: t("capabilityCenter.packs.filterUpdates"),
      count: updateCount,
    });
  }
  const byCategory = new Map<string, MarketItem[]>();
  for (const item of allMarket) {
    const id = item.entry.category || "other";
    byCategory.set(id, [...(byCategory.get(id) ?? []), item]);
  }
  const declared = new Set<string>();
  for (const cat of catalog?.categories ?? []) {
    if (cat.id === "all") continue;
    const items = byCategory.get(cat.id);
    if (items?.length) {
      categoryOptions.push({
        id: cat.id,
        label: categoryDisplayName(cat, t),
        count: items.length,
      });
      declared.add(cat.id);
    }
  }
  for (const [id, items] of byCategory) {
    if (!declared.has(id)) {
      categoryOptions.push({
        id,
        label:
          id === "other"
            ? t("settings.pluginSettings.marketplace.categories.other")
            : categoryDisplayName({ id, name: id }, t),
        count: items.length,
      });
    }
  }
  const activeCategory = categoryOptions.some((opt) => opt.id === category)
    ? category
    : "all";

  const filteredMarket = allMarket.filter((item) => {
    if (activeCategory === "__featured__" && !item.entry.featured) return false;
    if (activeCategory === "__updates__" && item.status !== "updateAvailable")
      return false;
    if (
      activeCategory !== "all" &&
      activeCategory !== "__featured__" &&
      activeCategory !== "__updates__" &&
      (item.entry.category || "other") !== activeCategory
    )
      return false;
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
        actions={
          <div className="flex shrink-0 items-center gap-2">
            <PackActions />
          </div>
        }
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
                  description = pluginDisplayDescription(
                    { ...pack, description: pack.description ?? "" },
                    t,
                  ),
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
                      <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                        v{pack.version}
                      </span>
                    }
                    description={
                      problem ||
                      description ||
                      t("settings.pluginSettings.detail.noDescription")
                    }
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
                      className="cap-pack-cell soft-ring group focus-visible:soft-ring-active"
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
                              <span
                                aria-hidden="true"
                                className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-destructive ring-2 ring-card"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-baseline gap-1.5">
                              <span className="cap-row-title truncate">{name}</span>
                              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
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
                                {description ||
                                  t("settings.pluginSettings.detail.noDescription")}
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
                          <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground">
                            {metaParts.join(" · ")}
                          </span>
                          {updateItem && (
                            <Stop>
                              <button
                                type="button"
                                className="cap-update-btn is-compact soft-ring tabular-nums focus-visible:soft-ring-active disabled:pointer-events-none disabled:opacity-50"
                                disabled={installBusy}
                                onClick={() =>
                                  void install(updateItem.entry, true)
                                }
                              >
                                <IconCircleArrowUp
                                  className="size-3.5 shrink-0"
                                  stroke={1.9}
                                />
                                <span>
                                  {updateItem.entry.targetVersion
                                    ? t("capabilityCenter.packs.updateToVersion", {
                                        version: updateItem.entry.targetVersion,
                                      })
                                    : t(
                                        "settings.pluginSettings.marketplace.update",
                                      )}
                                </span>
                              </button>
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
              value={activeCategory}
              onChange={setCategory}
              label={t("settings.pluginSettings.marketplace.title")}
            />
          )}
        </div>

        <div className="mt-3">
          {market.error ? (
            <div className="flex items-start justify-between gap-3 rounded-surface border border-destructive/30 bg-destructive/10 p-3.5 text-xs text-destructive">
              <div className="flex items-start gap-2">
                <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                <div>
                  <div className="font-medium">
                    {t("settings.pluginSettings.marketplace.loadError")}
                  </div>
                  <div className="mt-0.5 text-destructive/80">
                    {errorMessage}
                  </div>
                  {errorDetail && errorDetail !== errorMessage && (
                    <div className="mt-1 select-all break-all font-mono text-2xs text-destructive/70">
                      {errorDetail}
                    </div>
                  )}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-7 shrink-0 rounded-full border-destructive/40 text-xs hover:bg-destructive/10"
                onClick={() => void refresh(true)}
              >
                {t("common.retry")}
              </Button>
            </div>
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
            <div className="cap-empty-box p-10 text-center text-xs text-muted-foreground">
              <IconBox className="mx-auto size-7 text-muted-foreground" />
              <div className="mt-2 font-medium">
                {t("settings.pluginSettings.marketplace.emptyTitle")}
              </div>
              <p className="mt-1">
                {t("settings.pluginSettings.marketplace.emptyDescription")}
              </p>
            </div>
          ) : filteredMarket.length === 0 ? (
            <div className="cap-empty-box p-10 text-center text-xs text-muted-foreground">
              <IconBox className="mx-auto size-7 text-muted-foreground" />
              <div className="mt-2 font-medium">
                {t("settings.pluginSettings.marketplace.noMatches")}
              </div>
              <p className="mt-1">
                {t("settings.pluginSettings.marketplace.noMatchesHint")}
              </p>
              <Button
                variant="ghost"
                size="sm"
                className="mt-3 h-7.5 rounded-full text-xs"
                onClick={() => {
                  onQuery("");
                  setCategory("all");
                }}
              >
                {t("settings.pluginSettings.marketplace.resetFilter")}
              </Button>
            </div>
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
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">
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
        className="cap-grid-cell soft-ring group focus-visible:soft-ring-active"
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Glyph plugin={entry} className="size-10 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-1.5">
              <span className="cap-row-title truncate">{name}</span>
              {entry.featured && (
                <span className="cap-accent-text shrink-0 text-2xs font-medium">
                  {t("capabilityCenter.packs.filterFeatured")}
                </span>
              )}
              {entry.installedWithdrawn && (
                <StatusBadge tone="warning">
                  {t("capabilityCenter.packs.withdrawn")}
                </StatusBadge>
              )}
              {entry.installedScope === "manual" && (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {t("capabilityCenter.packs.installedManual")}
                </span>
              )}
              {entry.installedScope === "builtin" && (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {t("settings.pluginSettings.sourceBuiltin")}
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {description ||
                t("settings.pluginSettings.marketplace.noDescription")}
            </p>
            {metaParts.length > 0 && (
              <p className="mt-0.5 truncate text-2xs tabular-nums text-muted-foreground/80">
                {metaParts.join(" · ")}
              </p>
            )}
          </div>
        </div>
        <Stop>
          <div className="shrink-0">
            {status === "installing" ? (
              <Button
                variant="secondary"
                size="sm"
                disabled
                className="h-7 shrink-0 rounded-full bg-muted px-3 text-xs font-medium text-muted-foreground"
              >
                <IconLoader2 className="mr-1 size-3 animate-spin" />
                {t("settings.pluginSettings.marketplace.installing")}
              </Button>
            ) : status === "updateAvailable" ? (
              <button
                type="button"
                disabled={disabled}
                className="cap-update-btn soft-ring focus-visible:soft-ring-active disabled:pointer-events-none disabled:opacity-50"
                onClick={() => onUpdate(entry)}
              >
                <IconCircleArrowUp className="size-3.5 shrink-0" stroke={1.9} />
                <span>{t("settings.pluginSettings.marketplace.update")}</span>
              </button>
            ) : status === "installed" ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 shrink-0 cursor-pointer rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
                onClick={onOpen}
              >
                {t("capabilityCenter.packs.manage")}
              </Button>
            ) : status === "incompatible" ? (
              <Button
                variant="secondary"
                size="sm"
                disabled
                className="h-7 shrink-0 rounded-full bg-muted px-3 text-xs font-medium text-muted-foreground"
              >
                {t("capabilityCenter.packs.updateAppRequired")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                className="h-7 shrink-0 cursor-pointer rounded-full px-3 text-xs font-medium text-foreground"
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
        skillDisplayName({ ...skill, pluginId: skill.pack }, t),
        skillDisplayDescription({ ...skill, pluginId: skill.pack }, t),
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
          <div className="flex shrink-0 items-center gap-2">
            <TooltipButton
              label={t("settings.refreshSkills")}
              size="icon"
              className="size-8.5 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              disabled={state.loading}
              onClick={() => void run(() => cap.refresh())}
            >
              <IconRefresh
                className={cn("size-4", state.loading && "animate-spin")}
              />
            </TooltipButton>
            <Install skill />
          </div>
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
        <div className="mt-4 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-warning">
              <IconAlertTriangle className="size-4 shrink-0" />
              <span>
                {t("capabilityCenter.skills.issuesBanner", {
                  count: state.issues.length,
                })}
              </span>
            </div>
            <button
              type="button"
              className="soft-ring inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-foreground hover:underline focus-visible:soft-ring-active"
              aria-expanded={issuesOpen}
              onClick={() => setIssuesOpen(!issuesOpen)}
            >
              <span>
                {t(
                  issuesOpen
                    ? "capabilityCenter.skills.hideIssues"
                    : "capabilityCenter.skills.showIssues",
                )}
              </span>
              <IconChevronDown
                className={cn("size-3.5", issuesOpen && "rotate-180")}
              />
            </button>
          </div>
          {issuesOpen && (
            <div className="mt-2.5 space-y-2 border-t border-warning/20 pt-2.5">
              {state.issues.map((issue, i) => (
                <div key={`${issue.path}:${issue.code}:${i}`}>
                  <div className="font-medium text-foreground">
                    {t(skillIssueKey(issue.code))}
                  </div>
                  <div className="mt-0.5 break-all font-mono text-2xs text-muted-foreground">
                    {issue.path}
                    {issue.detail ? ` — ${issue.detail}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {state.loading && !allSkills.length ? (
        <div className="py-20 text-center text-sm text-muted-foreground">
          {t("capabilityCenter.loading")}
        </div>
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
    name = skillDisplayName({ ...skill, pluginId: skill.pack }, t),
    description = skillDisplayDescription(
      { ...skill, pluginId: skill.pack },
      t,
    ),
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
      description={description || t("capabilityCenter.skills.noDescription")}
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
          "cap-row soft-ring group focus-visible:soft-ring-active",
          parentDisabled && "opacity-65",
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
                      className="cap-code-chip soft-ring cursor-pointer focus-visible:soft-ring-active"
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
                <button
                  type="button"
                  className="cap-inline-link soft-ring shrink-0 cursor-pointer rounded text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:soft-ring-active"
                  onClick={() => cap.navigate({ tab: "packs", id: parentPack.id })}
                >
                  {t("capabilityCenter.sourcePlugin", {
                    name: pluginDisplayName(parentPack, t),
                  })}
                </button>
              </Stop>
            ) : (
              <span className="shrink-0 text-2xs text-muted-foreground">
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
            {description || t("capabilityCenter.skills.noDescription")}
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
          <div className="flex shrink-0 items-center gap-2">
            <TooltipButton
              label={t("settings.reloadMcp")}
              size="icon"
              className="size-8.5 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              disabled={reloading}
              onClick={() => void run(() => cap.reloadMcp())}
            >
              <IconRefresh
                className={cn("size-4", reloading && "animate-spin")}
              />
            </TooltipButton>
            <Button
              size="sm"
              className="h-8.5 shrink-0 cursor-pointer gap-1 rounded-full bg-foreground px-3.5 text-xs font-medium text-background shadow-xs hover:bg-foreground/90"
              aria-label={t("capabilityCenter.mcp.add")}
              onClick={() => cap.navigate({ tab: "mcp", editor: "new" })}
            >
              <IconPlus className="size-3.5" />
              <span>{t("capabilityCenter.mcp.add")}</span>
            </Button>
          </div>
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
        <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">
          <IconLoader2 className="mr-2 size-4 animate-spin" />
          {t("capabilityCenter.loading")}
        </div>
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
                  busy={state.busy.has(
                    `mcp:${JSON.stringify([server.pack, server.name])}`,
                  )}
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
    firstErrorLine = server.error?.split(/\r?\n/, 1)[0] ?? "";

  return (
    <CapabilityHoverCard
      title={title}
      badge={<StatusBadge tone={status.tone}>{status.label}</StatusBadge>}
      description={
        server.state === "failed" && server.error
          ? server.error
          : server.serverInfo?.description ||
            configSummary(server.config) ||
            server.name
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
        server.state === "ready"
          ? t("capabilityCenter.mcp.toolCount", { count: server.tools.length })
          : undefined,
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
          "cap-row soft-ring group focus-visible:soft-ring-active",
          parentDisabled && "opacity-65",
        )}
      >
        <span
          aria-hidden="true"
          className={cn("size-2 shrink-0 rounded-full", status.dotClass)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cap-row-title truncate">{title}</span>
            {/* 常规就绪态用左侧状态点与安静元信息表达，仅异常或待处理状态保留克制语义徽章，消除行内标签堆叠。 */}
            {server.state !== "ready" && enabled && !parentDisabled && (
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            )}
            <span className="text-2xs tabular-nums text-muted-foreground">
              {transport}
              {server.state === "ready"
                ? ` · ${t("capabilityCenter.mcp.toolCount", { count: server.tools.length })}`
                : ""}
            </span>
            {parentPack && (
              <Stop>
                <button
                  type="button"
                  className="cap-inline-link soft-ring shrink-0 cursor-pointer rounded text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:soft-ring-active"
                  onClick={() => cap.navigate({ tab: "packs", id: parentPack.id })}
                >
                  {t("capabilityCenter.sourcePlugin", {
                    name: pluginDisplayName(parentPack, t),
                  })}
                </button>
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
              : server.serverInfo?.description ||
                configSummary(server.config) ||
                server.name}
          </p>
        </div>
        <Stop>
          <div className="flex shrink-0 items-center gap-2">
            {enabled && !parentDisabled && server.state === "failed" && (
              status.needsLogin ? (
                <Button
                  variant="outline"
                  size="xs"
                  className="h-7 gap-1 border-warning/35 bg-warning/10 px-2.5 text-xs text-warning hover:bg-warning/15 hover:text-warning"
                  disabled={oauthPending}
                  onClick={() => void run(() => cap.login(server.name))}
                >
                  {oauthPending ? (
                    <IconLoader2 className="size-3.5 animate-spin" />
                  ) : (
                    <IconKey className="size-3.5" />
                  )}
                  {t("capabilityCenter.mcp.loginAction")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={retrying}
                  onClick={() => void run(() => cap.reloadMcp())}
                >
                  <IconRefresh
                    className={cn("size-3.5", retrying && "animate-spin")}
                  />
                  {t("capabilityCenter.mcp.retry")}
                </Button>
              )
            )}
            {!server.pack && (
              <Button
                variant="ghost"
                size="xs"
                className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                aria-label={t("common.edit")}
                onClick={() =>
                  cap.navigate({
                    tab: "mcp",
                    id: server.name,
                    editor: "edit",
                  })
                }
              >
                <IconPencil className="mr-1 size-3.5" />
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
