import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconAppWindow,
  IconBox,
  IconCheck,
  IconChevronRight,
  IconCircleArrowUp,
  IconDots,
  IconDownload,
  IconLoader2,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconServer,
  IconSparkles,
  IconUser,
  IconWebhook,
  IconX,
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
import {
  compareVersions,
  marketplaceErrorCode,
} from "@/services/plugin-marketplace.service";
import type { PackEntry } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type {
  MarketplacePlugin,
  MarketplacePluginStatus,
} from "@/types/plugin";
import {
  capabilityError,
  type CapabilityTab,
} from "@/stores/react/capabilities";
import {
  configSummary,
  serverTitle,
  stateLabelKey,
} from "../../app/mcp/mcp-presentation";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog";
import { PageHeading } from "../ui/PageHeading";
import { Skeleton } from "../ui/Skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { Install } from "./Install";
import {
  ErrorText,
  Glyph,
  SectionTitle,
  TooltipButton,
  packErrorText,
  packSourceLabel,
  useCapabilities,
  useCapabilityAction,
} from "./common";
import { PackDetail, SkillDetail, McpDetail } from "./Details";
import { TsPluginCenter, TsPluginDetail, TsPluginTitle } from "./TsPlugins";
import { McpEditor } from "./McpEditor";

type Translate = ReturnType<typeof useCoreMessages>["t"];

const CAPABILITY_TABS: readonly CapabilityTab[] = ["plugins", "packs", "skills", "mcp"];
/** 能力中心的顶栏左侧：四个分区（插件、能力包、技能、MCP），进入详情后接上下钻路径。 */
export function CapabilityToolbar() {
  const cap = useCapabilities(),
    state = useStore(cap.store),
    app = useApplication(),
    { t } = useCoreMessages(),
    packs = useStore(app.composer.store, (s) => s.packs);
  const location = state.location,
    // 能力包下的技能与 MCP 详情仍属于「能力包」分区，只高亮它。
    active = location.pack ? "packs" : location.tab;
  const parent = location.pack
    ? packs.find((item) => item.id === location.pack)
    : undefined;
  let name = "";
  if (location.pack) {
    // 插件内的能力显示原始名称。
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
      name = pack ? pluginDisplayName(pack, t) : location.id;
    } else if (location.tab === "skills") {
      const skill = state.skills.find((item) => item.id === location.id);
      name = skill
        ? skillDisplayName({ ...skill, pluginId: skill.pack }, t)
        : location.id;
    } else name = location.id;
  }
  return (
    <div className="page-toolbar-path window-no-drag">
      <nav
        className="flex shrink-0 items-center gap-0.5"
        aria-label={t("capabilityCenter.navigationLabel")}
      >
        {CAPABILITY_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            className={cn(
              "window-no-drag rounded-md px-2 py-1 hover:bg-accent/60 hover:text-foreground",
              active === tab && "bg-accent/70 text-foreground",
            )}
            onClick={() => cap.navigate({ tab })}
          >
            {t(`capabilityCenter.tabs.${tab}`)}
          </button>
        ))}
      </nav>
      {location.pack && (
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
          data.packs.some((item) => item.id === state.location.pack)
          ? { tab: "packs", id: state.location.pack }
          : { tab: state.location.pack ? "packs" : state.location.tab },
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
  ]);
  const location = state.location,
    pack = data.packs.find((item) => item.id === location.id),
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
        <div className="mx-auto flex h-full w-full max-w-4xl flex-col px-6 pb-10 pt-10 lg:px-8 lg:pt-14">
          <McpEditor
            key={JSON.stringify(location)}
            name={location.editor === "edit" ? location.id : undefined}
            onBack={() => cap.navigate({ tab: "mcp" })}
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
    ) : location.tab === "packs" && pack ? (
      <PackDetail pack={pack} />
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
          <div className="mx-auto flex w-full max-w-4xl flex-col px-6 pb-14 lg:px-8">
            {detail}
          </div>
        ) : (
          <div
            className={cn(
              "mx-auto flex w-full max-w-4xl flex-col px-6 lg:px-8",
              location.tab === "plugins" || location.tab === "packs"
                ? "pb-20 pt-8 lg:pt-10"
                : "pb-12 pt-10 lg:pt-14",
            )}
          >
            <CapabilityList tab={location.tab} />
          </div>
        )}
      </div>
    </main>
  );
}
/** 能力中心的三个分区列表。 */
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

/** 整行作为链接：Enter/Space 只响应行本身，行内控件的按键不误触发。 */
function rowKeys(open: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  };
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
function CenterSearch({
  value,
  placeholder,
  onChange,
}: {
  value: string;
  placeholder: string;
  onChange(value: string): void;
}) {
  return (
    <label className="relative mt-6 block w-full">
      <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        className="h-10 rounded-xl pl-9"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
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

// ───────────── 插件中心 ─────────────

type MarketItem = {
  plugin: MarketplacePlugin;
  status: MarketplacePluginStatus;
  installed?: PackEntry;
};
/** 按 id 或 name 认已装的能力包，市场版本更高时可更新。 */
function marketItem(
  plugin: MarketplacePlugin,
  packs: PackEntry[],
  installing: ReadonlySet<string>,
): MarketItem {
  if (installing.has(plugin.id) || installing.has(plugin.name))
    return { plugin, status: "installing" };
  const installed =
    packs.find((pack) => pack.id === plugin.id || pack.name === plugin.id) ??
    packs.find((pack) => pack.id === plugin.name || pack.name === plugin.name);
  if (!installed) return { plugin, status: "not_installed" };
  if (
    plugin.version &&
    installed.version &&
    compareVersions(plugin.version, installed.version) > 0
  )
    return { plugin, status: "has_update", installed };
  return { plugin, status: "installed", installed };
}
/** 能力包页头与设置页共用的操作：刷新在前，「添加」在后。 */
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
        onClick={() => void refresh()}
      >
        <IconRefresh className={cn("size-4", busy && "animate-spin")} />
      </TooltipButton>
      <Install />
    </>
  );
}
/** 刷新能力包与技能（市场重试时一并重取索引），读取失败给出提示。 */
function useRefreshPacks() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages();
  return async (market = false) => {
    await Promise.all([cap.refresh(), market ? cap.market.retry() : undefined]);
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
    data = useStore(app.composer.store),
    market = useStore(cap.market.store),
    installBusy = useStore(cap.store, (s) => s.busy.has("install:pack")),
    refresh = useRefreshPacks();
  const [detail, setDetail] = useState<MarketplacePlugin | null>(null),
    [installing, setInstalling] = useState<ReadonlySet<string>>(new Set());
  const installingRef = useRef(installing),
    mounted = useRef(true),
    previousIdentity = useRef(identity);
  installingRef.current = installing;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (previousIdentity.current === identity) return;
    previousIdentity.current = identity;
    // 已打开的市场弹窗与进行中的市场安装都属于原身份，换账号后作废。
    if (installingRef.current.size) cap.cancelInstall("pack");
    setDetail(null);
    setInstalling(new Set());
  }, [identity, cap]);
  const keyword = query.trim().toLowerCase(),
    packs = data.packs,
    visiblePacks = filterPacks(packs, keyword, t),
    catalog = market.catalog,
    all = (catalog?.plugins ?? []).map((plugin) =>
      marketItem(plugin, packs, installing),
    ),
    filtered = keyword
      ? all.filter(({ plugin }) =>
          matches(keyword, [
            pluginDisplayName(plugin, t),
            pluginDisplayDescription(plugin, t),
            ...pluginDisplayTags(plugin),
            plugin.name,
            plugin.author,
          ]),
        )
      : all;
  const updates = new Set(
    all
      .filter((item) => item.status === "has_update" && item.installed)
      .map((item) => item.installed!.id),
  );
  // 按市场声明的分类顺序分组；未声明但被打标的分类排在后面，都没有时归入「精选」。
  const groups: { id: string; name: string; items: MarketItem[] }[] = [];
  const byCategory = new Map<string, MarketItem[]>();
  for (const item of all) {
    const id = item.plugin.category || "other";
    byCategory.set(id, [...(byCategory.get(id) ?? []), item]);
  }
  const declared = new Set<string>();
  for (const category of catalog?.categories ?? []) {
    if (category.id === "all") continue;
    const items = byCategory.get(category.id);
    if (items?.length) {
      groups.push({
        id: category.id,
        name: categoryDisplayName(category, t),
        items,
      });
      declared.add(category.id);
    }
  }
  for (const [id, items] of byCategory)
    if (!declared.has(id))
      groups.push({
        id,
        name:
          id === "other"
            ? t("settings.pluginSettings.marketplace.categories.other")
            : categoryDisplayName({ id, name: id }, t),
        items,
      });
  if (!groups.length && all.length)
    groups.push({
      id: "featured",
      name: t("settings.pluginSettings.marketplace.featured"),
      items: all,
    });
  async function install(plugin: MarketplacePlugin, update: boolean) {
    const key = plugin.id || plugin.name,
      name = plugin.displayName || plugin.name,
      notice = app.foundation.notices.showNotice;
    const target = update
      ? marketItem(plugin, packs, new Set()).installed?.id
      : undefined;
    setInstalling((current) => new Set(current).add(key));
    try {
      // 市场来源由服务端索引下发，直接安装，不再经来源确认；同名冲突只提示。
      const result = await cap.installPack(
        plugin.downloadType === "git"
          ? {
              type: "git",
              url: plugin.downloadUrl,
              ref: plugin.gitRef,
              subpath: plugin.subpath,
            }
          : { type: "url", url: plugin.downloadUrl },
        target ? { conflictAction: "updateExisting", target } : {},
      );
      if (!result || !mounted.current) return;
      if ("conflict" in result)
        notice(
          "error",
          t("settings.pluginSettings.marketplace.installConflict", { name }),
        );
      else
        notice(
          "success",
          t(
            update
              ? "settings.pluginSettings.marketplace.updateSuccess"
              : "settings.pluginSettings.marketplace.installSuccess",
            { name },
          ),
        );
    } catch (error) {
      if (mounted.current) notice("error", capabilityError(error, t));
    } finally {
      if (mounted.current)
        setInstalling((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
    }
  }
  const rowProps = {
    disabled: installBusy,
    onDetail: setDetail,
    onInstall: (plugin: MarketplacePlugin) => void install(plugin, false),
    onUpdate: (plugin: MarketplacePlugin) => void install(plugin, true),
  };
  const errorMessage = t(
      `settings.pluginSettings.marketplace.errors.${marketplaceErrorCode(market.error)}`,
    ),
    errorDetail = market.error
      ? market.error instanceof Error
        ? market.error.message
        : String(market.error)
      : "";
  const detailItem = detail ? marketItem(detail, packs, installing) : null;
  return (
    <>
      <PageHeading
        title={t("settings.pluginSettings.title")}
        description={t("settings.pluginSettings.subtitle")}
        actions={
          <div className="flex shrink-0 items-center gap-2">
            <PackActions />
          </div>
        }
      />
      <div className="relative mt-6 w-full">
        <IconSearch className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-9.5 rounded-xl border-border/60 bg-muted/40 pl-9.5 pr-8 text-xs focus:bg-background"
          aria-label={t("settings.pluginSettings.searchPlugins")}
          placeholder={t("settings.pluginSettings.searchPlugins")}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
        {query && (
          <button
            type="button"
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            aria-label={t("common.clear")}
            onClick={() => onQuery("")}
          >
            <IconX className="size-3.5" />
          </button>
        )}
      </div>
      <section className="mt-7">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">
          {t("settings.pluginSettings.installed")}
        </h2>
        <ErrorText error={data.catalogErrors.packs} className="mt-3" />
        {packs.length > 0 ? (
          <div className="mt-3.5 flex flex-wrap items-center gap-3">
            {visiblePacks.map((pack) => {
              const problem = packErrorText(pack, t),
                label = duplicateLabel(pack, packs, t);
              return (
                <Tooltip key={pack.id}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        "group relative size-11 shrink-0 cursor-pointer overflow-hidden rounded-xl transition-transform hover:scale-105 focus-visible:soft-ring-active active:scale-95",
                        !pack.enabled && "opacity-50",
                      )}
                      aria-label={pluginDisplayName(pack, t)}
                      onClick={() =>
                        cap.navigate({ tab: "packs", id: pack.id })
                      }
                    >
                      <Glyph plugin={pack} className="size-full rounded-xl" />
                      {problem ? (
                        <span className="absolute right-1 top-1 size-2 rounded-full bg-destructive ring-2 ring-background" />
                      ) : (
                        updates.has(pack.id) && (
                          <span className="absolute right-1 top-1 size-2 rounded-full bg-emerald-500 ring-2 ring-background" />
                        )
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-xs">
                    <div className="font-medium">
                      {pluginDisplayName(pack, t)}
                    </div>
                    {label && (
                      <div className="text-[11px] text-muted-foreground">
                        {label}
                      </div>
                    )}
                    <div className="text-[11px] text-muted-foreground">
                      v{pack.version} ·{" "}
                      {t(
                        pack.enabled
                          ? "capabilityCenter.enabled"
                          : "capabilityCenter.disabled",
                      )}
                    </div>
                    {problem && (
                      <div className="text-[11px] text-destructive">
                        {problem}
                      </div>
                    )}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>
        ) : (
          !data.loading &&
          !data.catalogErrors.packs && (
            <div className="mt-3 rounded-xl border border-dashed border-border/60 p-6 text-center text-xs text-muted-foreground">
              {t("settings.pluginSettings.empty")}
            </div>
          )
        )}
      </section>
      <div className="mt-8 border-t border-border/40" />
      <section className="mt-6">
        {keyword ? (
          <div>
            <h3 className="mb-3 text-sm font-semibold tracking-tight text-foreground">
              {t("settings.pluginSettings.marketplace.searchResults")}
              {!!filtered.length && (
                <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                  ({filtered.length})
                </span>
              )}
            </h3>
            {filtered.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/60 p-10 text-center text-xs text-muted-foreground">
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
                  onClick={() => onQuery("")}
                >
                  {t("settings.pluginSettings.marketplace.resetFilter")}
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-x-6 gap-y-2.5 md:grid-cols-2">
                {filtered.map((item) => (
                  <MarketRow key={item.plugin.id} item={item} {...rowProps} />
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-8">
            {market.error ? (
              <div className="flex items-start justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-3.5 text-xs text-destructive">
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
                      <div className="mt-1 select-all break-all font-mono text-[11px] text-destructive/70">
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
              <div className="space-y-6">
                {[0, 1].map((group) => (
                  <div key={group} className="space-y-3">
                    <Skeleton className="h-4 w-20 rounded-md" />
                    <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
                      {[0, 1, 2, 3].map((row) => (
                        <div key={row} className="flex items-center gap-3 p-2">
                          <Skeleton className="size-10 shrink-0 rounded-xl" />
                          <div className="flex-1 space-y-1.5">
                            <Skeleton className="h-3.5 w-1/2" />
                            <Skeleton className="h-3 w-3/4" />
                          </div>
                          <Skeleton className="h-7 w-12 shrink-0 rounded-full" />
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              !catalog?.plugins.length && (
                <div className="rounded-xl border border-dashed border-border/60 p-10 text-center text-xs text-muted-foreground">
                  <IconBox className="mx-auto size-7 text-muted-foreground" />
                  <div className="mt-2 font-medium">
                    {t("settings.pluginSettings.marketplace.emptyTitle")}
                  </div>
                  <p className="mt-1">
                    {t("settings.pluginSettings.marketplace.emptyDescription")}
                  </p>
                </div>
              )
            )}
            {groups.map((group) => (
              <div key={group.id}>
                <h3 className="mb-3 text-sm font-semibold tracking-tight text-foreground">
                  {group.name}
                </h3>
                <div className="grid grid-cols-1 gap-x-6 gap-y-2.5 md:grid-cols-2">
                  {group.items.map((item) => (
                    <MarketRow key={item.plugin.id} item={item} {...rowProps} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      {detail && detailItem && (
        <MarketDetail
          item={detailItem}
          disabled={installBusy}
          onClose={() => setDetail(null)}
          onInstall={() => void install(detail, false)}
          onUpdate={() => void install(detail, true)}
        />
      )}
    </>
  );
}
function MarketRow({
  item,
  disabled,
  onDetail,
  onInstall,
  onUpdate,
}: {
  item: MarketItem;
  disabled: boolean;
  onDetail(plugin: MarketplacePlugin): void;
  onInstall(plugin: MarketplacePlugin): void;
  onUpdate(plugin: MarketplacePlugin): void;
}) {
  const { t } = useCoreMessages(),
    { plugin, status } = item,
    name = pluginDisplayName(plugin, t),
    description = pluginDisplayDescription(plugin, t);
  return (
    <div
      role="button"
      tabIndex={0}
      className="group flex cursor-pointer items-center justify-between gap-3 rounded-xl p-2 hover:bg-muted/50"
      onClick={() => onDetail(plugin)}
      onKeyDown={rowKeys(() => onDetail(plugin))}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Glyph plugin={plugin} className="size-10 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className="truncate text-sm font-medium tracking-tight text-foreground group-hover:text-primary"
              title={name}
            >
              {name}
            </span>
          </div>
          <p
            className="mt-0.5 truncate text-xs text-muted-foreground"
            title={description}
          >
            {description ||
              t("settings.pluginSettings.marketplace.noDescription")}
          </p>
        </div>
      </div>
      <div className="shrink-0" onClick={(event) => event.stopPropagation()}>
        {status === "installing" ? (
          <Button
            variant="secondary"
            size="sm"
            disabled
            className="h-7.5 shrink-0 rounded-full bg-muted px-3.5 text-xs font-medium text-muted-foreground"
          >
            <IconLoader2 className="mr-1 size-3 animate-spin" />
            {t("settings.pluginSettings.marketplace.installing")}
          </Button>
        ) : status === "has_update" ? (
          <Button
            size="sm"
            disabled={disabled}
            className="h-7.5 shrink-0 cursor-pointer rounded-full bg-emerald-600 px-3.5 text-xs font-semibold text-white shadow-xs hover:bg-emerald-700"
            onClick={() => onUpdate(plugin)}
          >
            <IconCircleArrowUp className="mr-1 size-3.5" />
            {t("settings.pluginSettings.marketplace.update")}
          </Button>
        ) : status === "installed" ? (
          <div className="flex shrink-0 items-center gap-1">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-400">
              <IconCheck className="size-3" />
              {t("settings.pluginSettings.marketplace.installed")}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 cursor-pointer rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("settings.pluginSettings.marketplace.viewDetails")}
              onClick={() => onDetail(plugin)}
            >
              <IconDots className="size-4" />
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            className="h-7.5 shrink-0 cursor-pointer rounded-full border border-border/80 bg-secondary/80 px-3.5 text-xs font-semibold text-foreground shadow-2xs transition-transform hover:border-foreground/30 hover:bg-secondary active:scale-95"
            onClick={() => onInstall(plugin)}
          >
            {t("settings.pluginSettings.marketplace.install")}
          </Button>
        )}
      </div>
    </div>
  );
}
const MARKET_CAPABILITIES = [
  {
    key: "skills",
    label: "Skills",
    Icon: IconSparkles,
    color: "text-amber-500",
  },
  {
    key: "mcpServers",
    label: "MCP Servers",
    Icon: IconServer,
    color: "text-blue-500",
  },
  {
    key: "apps",
    label: "Apps",
    Icon: IconAppWindow,
    color: "text-emerald-500",
  },
  { key: "hooks", label: "Hooks", Icon: IconWebhook, color: "text-purple-500" },
] as const;
/** 市场详情：安装后弹窗保持打开，按钮随状态显示安装中。 */
function MarketDetail({
  item,
  disabled,
  onClose,
  onInstall,
  onUpdate,
}: {
  item: MarketItem;
  disabled: boolean;
  onClose(): void;
  onInstall(): void;
  onUpdate(): void;
}) {
  const { t } = useCoreMessages(),
    { plugin, status } = item,
    description = pluginDisplayDescription(plugin, t),
    tags = pluginDisplayTags(plugin),
    capabilities = plugin.capabilities ?? {},
    heading =
      "text-xs font-semibold uppercase tracking-wider text-muted-foreground";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <div className="flex items-start gap-4">
            <Glyph plugin={plugin} className="size-11" />
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-xl font-bold tracking-tight">
                {pluginDisplayName(plugin, t)}
              </DialogTitle>
              <DialogDescription className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                {plugin.author && (
                  <>
                    <span className="inline-flex items-center gap-1 font-medium text-foreground/80">
                      <IconUser className="size-3.5" />
                      {plugin.author}
                    </span>
                    <span>·</span>
                  </>
                )}
                <span>v{plugin.version}</span>
                {plugin.updatedAt && (
                  <>
                    <span>·</span>
                    <span>{plugin.updatedAt.slice(0, 10)}</span>
                  </>
                )}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <div className="mt-4 space-y-4 text-sm">
          <div>
            <h4 className={heading}>
              {t("settings.pluginSettings.marketplace.overview")}
            </h4>
            <p className="mt-1.5 whitespace-pre-line leading-relaxed text-foreground/90">
              {description ||
                t("settings.pluginSettings.marketplace.noDescription")}
            </p>
          </div>
          {!!tags.length && (
            <div>
              <h4 className={heading}>
                {t("settings.pluginSettings.marketplace.tags")}
              </h4>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center rounded-md bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}
          <div>
            <h4 className={heading}>
              {t("settings.pluginSettings.marketplace.capabilities")}
            </h4>
            <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
              {MARKET_CAPABILITIES.map(({ key, label, Icon, color }) => (
                <div
                  key={key}
                  className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 p-2.5"
                >
                  <Icon className={cn("size-4 shrink-0", color)} />
                  <div>
                    <div className="font-medium">{label}</div>
                    <div className="text-muted-foreground">
                      {capabilities[key]
                        ? t("settings.pluginSettings.marketplace.countItems", {
                            count: capabilities[key],
                          })
                        : t("settings.pluginSettings.detail.unavailable")}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
          {!!capabilities.mcpServerNames?.length && (
            <div>
              <h4 className={heading}>
                {t("settings.pluginSettings.marketplace.mcpServersIncluded")}
              </h4>
              <ul className="mt-1.5 list-inside list-disc space-y-0.5 text-xs text-muted-foreground">
                {capabilities.mcpServerNames.map((name) => (
                  <li key={name} className="font-mono">
                    {name}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <DialogFooter className="mt-6 flex items-center justify-between sm:justify-between">
          <Button variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
          <div>
            {status === "installing" ? (
              <Button variant="secondary" disabled className="gap-1.5">
                <IconLoader2 className="size-4 animate-spin" />
                {t("settings.pluginSettings.marketplace.installing")}
              </Button>
            ) : status === "has_update" ? (
              <Button
                disabled={disabled}
                className="gap-1.5 bg-emerald-600 font-medium text-white hover:bg-emerald-700"
                onClick={onUpdate}
              >
                <IconCircleArrowUp className="size-4" />
                {t("settings.pluginSettings.marketplace.update")}
              </Button>
            ) : status === "installed" ? (
              <Button
                variant="secondary"
                disabled
                className="gap-1.5 font-medium text-muted-foreground"
              >
                <IconCheck className="size-4 text-emerald-600" />
                {t("settings.pluginSettings.marketplace.installed")}
              </Button>
            ) : (
              <Button
                disabled={disabled}
                className="gap-1.5 font-medium"
                onClick={onInstall}
              >
                <IconDownload className="size-4" />
                {t("settings.pluginSettings.marketplace.install")}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ───────────── 技能中心 ─────────────

function SkillCenter({
  query,
  onQuery,
}: {
  query: string;
  onQuery(value: string): void;
}) {
  const cap = useCapabilities(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    run = useCapabilityAction();
  const keyword = query.trim().toLowerCase(),
    standalone = state.skills.filter((skill) => !skill.pack),
    skills = keyword
      ? standalone.filter((skill) =>
          matches(keyword, [
            skillDisplayName(skill, t),
            skillDisplayDescription(skill, t),
            skill.name,
            skill.description,
            skill.shortDescription,
          ]),
        )
      : standalone;
  return (
    <>
      <PageHeading
        title={t("capabilityCenter.skills.title")}
        description={t("capabilityCenter.skills.description")}
        actions={
          <div className="flex shrink-0 items-center gap-1">
            <Install skill />
            <TooltipButton
              label={t("settings.refreshSkills")}
              size="icon"
              disabled={state.loading}
              onClick={() => void run(() => cap.refresh())}
            >
              <IconRefresh
                className={cn("size-5", state.loading && "animate-spin")}
              />
            </TooltipButton>
          </div>
        }
      />
      <CenterSearch
        value={query}
        placeholder={t("capabilityCenter.skills.search")}
        onChange={onQuery}
      />
      <ErrorText error={state.error} className="mt-3" />
      {state.loading && !standalone.length ? (
        <div className="py-20 text-center text-sm text-muted-foreground">
          {t("capabilityCenter.loading")}
        </div>
      ) : !standalone.length ? (
        <CenterEmpty
          title={t("capabilityCenter.skills.empty")}
          description={t("capabilityCenter.skills.emptyDescription")}
        />
      ) : (
        <section className="mt-8">
          <SectionTitle
            title={t("capabilityCenter.installed")}
            count={standalone.length}
          />
          {skills.length ? (
            <div className="grid gap-x-8 sm:grid-cols-2">
              {skills.map((skill) => (
                <SkillCenterRow
                  key={skill.id}
                  skill={skill}
                  busy={state.busy.has(`skill:${skill.id}`)}
                  onToggle={(value) =>
                    void run(() => cap.setSkillEnabled(skill.id, value))
                  }
                />
              ))}
            </div>
          ) : (
            <div className="py-16 text-center text-sm text-muted-foreground">
              {t("capabilityCenter.noMatches")}
            </div>
          )}
        </section>
      )}
      {!!state.issues.length && (
        <section className="mt-8">
          <SectionTitle
            title={t("capabilityCenter.skills.issuesTitle")}
            count={state.issues.length}
          />
          {state.issues.map((issue, i) => (
            <div
              key={`${issue.path}:${issue.code}:${i}`}
              className="flex items-start gap-3 border-b border-border/50 py-3"
            >
              <IconAlertCircle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="min-w-0 flex-1">
                <div className="text-sm">{t(skillIssueKey(issue.code))}</div>
                <div className="mt-0.5 break-all text-2xs text-muted-foreground">
                  {issue.path}
                </div>
                {issue.detail && (
                  <div className="mt-0.5 break-all text-2xs text-muted-foreground">
                    {issue.detail}
                  </div>
                )}
              </div>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
function SkillCenterRow({
  skill,
  busy,
  onToggle,
}: {
  skill: SkillEntry;
  busy: boolean;
  onToggle(value: boolean): void;
}) {
  const { t } = useCoreMessages(),
    cap = useCapabilities(),
    name = skillDisplayName(skill, t);
  return (
    <div className="group flex min-h-[76px] items-center gap-3 border-b border-border/50 py-3 hover:bg-accent/20">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
        onClick={() => cap.navigate({ tab: "skills", id: skill.id })}
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/70">
          <IconSparkles className="size-5 text-muted-foreground" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-medium">{name}</span>
            {skill.shadowedBy && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning">
                    {t("capabilityCenter.skills.shadowed")}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-sm break-all">
                  {t("capabilityCenter.skills.shadowedBy", {
                    path: skill.shadowedBy,
                  })}
                </TooltipContent>
              </Tooltip>
            )}
          </span>
          <span className="mt-0.5 block truncate text-xs leading-5 text-muted-foreground">
            {skillDisplayDescription(skill, t) ||
              t("capabilityCenter.skills.noDescription")}
          </span>
        </span>
      </button>
      <Switch
        checked={skill.enabled}
        disabled={busy}
        aria-label={t(
          skill.enabled ? "settings.disableItem" : "settings.enableItem",
          { name },
        )}
        onCheckedChange={onToggle}
      />
    </div>
  );
}

// ───────────── MCP 中心 ─────────────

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
    run = useCapabilityAction();
  const keyword = query.trim().toLowerCase(),
    rows = data.servers.filter((server) => !server.pack && !server.provider),
    servers = keyword
      ? rows.filter((server) =>
          matches(keyword, [
            server.serverInfo?.title,
            server.serverInfo?.description,
            server.name,
          ]),
        )
      : rows,
    reloading = data.loading || state.busy.has("reload:mcp");
  return (
    <>
      <PageHeading
        title={t("capabilityCenter.mcp.title")}
        description={t("capabilityCenter.mcp.description")}
        actions={
          <div className="flex items-center gap-1">
            <TooltipButton
              label={t("capabilityCenter.mcp.add")}
              size="icon"
              onClick={() => cap.navigate({ tab: "mcp", editor: "new" })}
            >
              <IconPlus className="size-5" />
            </TooltipButton>
            <TooltipButton
              label={t("settings.reloadMcp")}
              size="icon"
              disabled={reloading}
              onClick={() => void run(() => cap.reloadMcp())}
            >
              <IconRefresh
                className={cn("size-5", reloading && "animate-spin")}
              />
            </TooltipButton>
          </div>
        }
      />
      <CenterSearch
        value={query}
        placeholder={t("capabilityCenter.mcp.search")}
        onChange={onQuery}
      />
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
        <section className="mt-8">
          <SectionTitle
            title={t("capabilityCenter.configured")}
            count={rows.length}
          />
          {servers.length ? (
            <div className="grid gap-x-8 sm:grid-cols-2">
              {servers.map((server) => {
                const title = serverTitle(server),
                  enabled = server.config.enabled !== false;
                return (
                  <div
                    key={server.name}
                    className="group flex min-h-[82px] items-center gap-3 border-b border-border/50 py-3 hover:bg-accent/20"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      onClick={() =>
                        cap.navigate({ tab: "mcp", id: server.name })
                      }
                    >
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/70">
                        <IconServer className="size-5 text-muted-foreground" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          {title}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {server.serverInfo?.description ||
                            configSummary(server.config) ||
                            server.name}
                        </span>
                        <span className="mt-1 block text-2xs text-muted-foreground/80">
                          {t(stateLabelKey(server))} ·{" "}
                          {t("capabilityCenter.mcp.toolCount", {
                            count: server.tools.length,
                          })}
                        </span>
                      </span>
                    </button>
                    <Switch
                      checked={enabled}
                      disabled={state.busy.has(
                        `mcp:${JSON.stringify([undefined, server.name])}`,
                      )}
                      aria-label={t(
                        enabled
                          ? "settings.disableItem"
                          : "settings.enableItem",
                        { name: title },
                      )}
                      onCheckedChange={(value) =>
                        void run(
                          () => cap.setMcpEnabled(server.name, value),
                          t(
                            value
                              ? "capabilityCenter.mcp.enabledNotice"
                              : "capabilityCenter.mcp.disabledNotice",
                            { name: title },
                          ),
                        )
                      }
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-16 text-center text-sm text-muted-foreground">
              {t("capabilityCenter.noMatches")}
            </div>
          )}
        </section>
      )}
    </>
  );
}
