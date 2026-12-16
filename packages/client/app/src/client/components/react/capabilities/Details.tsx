import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconBox,
  IconChevronDown,
  IconCircleArrowUp,
  IconCopy,
  IconDownload,
  IconFolder,
  IconFolderOpen,
  IconKey,
  IconPackage,
  IconPencil,
  IconPlug,
  IconRefresh,
  IconRosetteDiscountCheckFilled,
  IconSparkles,
  IconTool,
  IconTrash,
  type TablerIcon,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import type { PackEntry } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type {
  McpServerEntry,
  McpToolInfo,
} from "@/services/mcp.service";
import { capabilityError, mcpKey, type CapabilityLocation } from "@/stores/react/capabilities";
import {
  pluginDisplayName,
  pluginDisplayDescription,
  pluginDisplayTags,
} from "@/lib/plugin-presentation";
import {
  skillDisplayName,
  skillDisplayDescription,
} from "@/lib/skill-presentation";
import { cn } from "@/lib/utils";
import {
  authLabelKey,
  configSummary,
  displayUrl,
  serverTitle,
  stateLabelKey,
} from "../../app/mcp/mcp-presentation";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { SearchInput } from "../ui/SearchInput";
import { Spinner } from "../ui/Spinner";
import { StatusDot } from "../ui/StatusDot";
import { Switch } from "../ui/Switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { Markdown } from "../chat/Markdown";
import {
  CapabilityDetailHeader,
  Confirmation,
  Glyph,
  SectionTitle,
  TooltipButton,
  marketDisplayVersion,
  packErrorText,
  packSourceLabel,
  resolveMarketItem,
  resolvePackGlyphSource,
  useCapabilities,
  useCapabilityAction,
  useMarketPackInstall,
} from "./common";

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 能力包 MCP 的摘要：被覆盖或出错时给原因，否则是传输方式、地址或命令与是否需要 OAuth。 */
function serverSummary(server: McpServerEntry, t: Translate) {
  if (server.shadowed) return t("settings.pluginSettings.detail.mcpShadowed");
  if (server.error) return server.error;
  const { config } = server,
    parts = config.url === undefined ? ["STDIO"] : ["HTTP", displayUrl(config.url)];
  if (config.command !== undefined)
    parts.push(t("chat.pluginErrors.command", { value: config.command }));
  if (config.oauth_resource !== undefined)
    parts.push(t("chat.pluginErrors.oauthRequired"));
  return parts.join(" · ");
}

/** 根据 MCP 运行状态与认证状态计算徽章文案与语义色调（列表与详情共用，状态点与徽章同色）。 */
export function mcpStatusDisplay(
  server: Pick<McpServerEntry, "state" | "authStatus">,
  t: Translate,
): { tone: BadgeTone; label: string; needsLogin: boolean } {
  const label = t(stateLabelKey(server));
  if (server.state === "ready") return { tone: "success", label, needsLogin: false };
  if (server.state === "starting") return { tone: "info", label, needsLogin: false };
  if (server.state === "failed") {
    return server.authStatus === "notLoggedIn"
      ? { tone: "warning", label: t("capabilityCenter.mcp.needsLogin"), needsLogin: true }
      : { tone: "danger", label, needsLogin: false };
  }
  return { tone: "neutral", label, needsLogin: false };
}

/** 开关与其前面的「已启用 / 已停用」文字，字号收至 12px 匹配 36×20 紧凑开关。 */
export function EnabledSwitch({
  label,
  className,
  ...props
}: Parameters<typeof Switch>[0] & { label: string }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-xs text-muted-foreground",
        className,
      )}
    >
      <span>{label}</span>
      <Switch {...props} />
    </div>
  );
}
/** 只有图标的删除类按钮，进行中换成转圈。 */
export function RemoveButton({
  label,
  busy,
  onClick,
}: {
  label: string;
  busy: boolean;
  onClick(): void;
}) {
  return (
    <TooltipButton
      label={label}
      size="icon-sm"
      disabled={busy}
      onClick={onClick}
    >
      {busy ? <Spinner /> : <IconTrash />}
    </TooltipButton>
  );
}
/** 详情页里的空态与失败态：统一柔和虚线容器，与列表页空态同源。 */
export function Placeholder({
  icon: PlaceholderIcon,
  tone = "muted",
  children,
}: {
  icon?: TablerIcon;
  tone?: "muted" | "destructive";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "cap-empty-box mt-3 flex min-h-24 items-center gap-3 px-4 py-4 text-xs",
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {PlaceholderIcon && <PlaceholderIcon className="size-4 shrink-0" />}
      {children}
    </div>
  );
}
/** 整行作为链接；行内开关单独处理点击，不触发进入详情。 */
export function linkProps(label: string, open: () => void) {
  return {
    role: "link",
    tabIndex: 0,
    "aria-label": label,
    onClick: open,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    },
  } as const;
}
export function Stop({ children }: { children: ReactNode }) {
  return (
    <span className="contents" onClick={(event) => event.stopPropagation()}>
      {children}
    </span>
  );
}

/** 来源徽章形态的可点链接，跳到来源能力包。 */
function SourceLink({
  onClick,
  children,
}: {
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="rounded-full focus-ring"
      onClick={onClick}
    >
      <Badge tone="info">{children}</Badge>
    </button>
  );
}

/** 元数据条里的一格：标题加内容。 */
function StatCell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="cap-stat-cell">
      <div className="text-xs text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

/** 去掉 SKILL.md 开头的 front matter，只展示正文。 */
function stripFrontMatter(source: string) {
  return source.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, "");
}

/**
 * 卸载或删除流程：确认即关闭，操作在后台进行，标题区按钮显示进行中；
 * 完成后若用户仍停在原页面，就回到 back 指定的列表。
 */
function useRemoveFlow() {
  const cap = useCapabilities(),
    app = useApplication(),
    run = useCapabilityAction(),
    [confirming, setConfirming] = useState(false),
    [removing, setRemoving] = useState(false);
  return {
    confirming,
    removing,
    ask: () => setConfirming(true),
    cancel: () => setConfirming(false),
    confirm(options: {
      remove(): Promise<unknown>;
      notice: string;
      back: CapabilityLocation;
    }) {
      setConfirming(false);
      setRemoving(true);
      void run(async () => {
        const location = cap.store.getState().location;
        await options.remove();
        app.foundation.notices.showNotice("success", options.notice);
        if (cap.store.getState().location === location) cap.navigate(options.back);
      }).finally(() => setRemoving(false));
    },
  };
}

/**
 * 能力包统一详情页：同时承接「已安装能力包」与「市场未安装能力包」的整页下钻，
 * 避免同一个能力包在列表和市场出现整页/弹窗两套割裂体验。
 */
export function PackDetail({
  id,
  pack: initialPack,
}: {
  id?: string;
  pack?: PackEntry;
}) {
  const cap = useCapabilities(),
    shell = useShell(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    data = useStore(app.composer.store),
    market = useStore(cap.market.store),
    run = useCapabilityAction(),
    removal = useRemoveFlow(),
    installBusy = state.busy.has("install:pack");
  const { installing, install } = useMarketPackInstall();

  const targetId = id ?? initialPack?.id ?? "";
  const marketEntry = market.catalog?.packs.find(
    (entry) =>
      entry.name === targetId ||
      entry.installedId === targetId ||
      (initialPack &&
        (entry.installedId === initialPack.id ||
          entry.name === initialPack.name)),
  );
  const pack =
    initialPack ??
    data.packs.find((item) => item.id === targetId) ??
    (marketEntry?.installedId
      ? data.packs.find((item) => item.id === marketEntry.installedId)
      : data.packs.find((item) => item.name === targetId));
  const resolvedMarketEntry =
    marketEntry ??
    (pack
      ? market.catalog?.packs.find(
          (entry) => entry.installedId === pack.id || entry.name === pack.name,
        )
      : undefined);

  if (!pack && !resolvedMarketEntry) {
    return data.loading || market.loading ? (
      <div className="flex items-center gap-2 pt-12 text-sm text-muted-foreground">
        <Spinner size="md" />
        {t("settings.pluginSettings.loadingEllipsis")}
      </div>
    ) : (
      <div className="pt-12">
        <Placeholder icon={IconBox}>
          <span>{t("capabilityCenter.packs.notFound")}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => cap.navigate({ tab: "packs" })}
          >
            {t("capabilityCenter.packs.backToList")}
          </Button>
        </Placeholder>
      </div>
    );
  }

  const marketState = resolvedMarketEntry
    ? resolveMarketItem(resolvedMarketEntry, data.packs, installing)
    : null;
  const isInstallingThis = marketState?.status === "installing";
  // 已安装的包由这个市场条目托管时，才有更新与下架状态可言。
  const managedHere = Boolean(
    pack &&
      resolvedMarketEntry?.managedByMarket &&
      resolvedMarketEntry.installedId === pack.id,
  );
  const hasUpdate = Boolean(
    managedHere &&
      marketState?.status === "updateAvailable" &&
      resolvedMarketEntry?.targetVersion,
  );
  const isWithdrawn = Boolean(
    managedHere && resolvedMarketEntry?.installedWithdrawn,
  );
  const isManualConflictWithMarket = Boolean(
    pack &&
      !pack.builtin &&
      pack.namespace !== "market" &&
      resolvedMarketEntry &&
      resolvedMarketEntry.installedScope === "manual",
  );
  const isIncompatible = Boolean(
    !pack && marketState?.status === "incompatible",
  );
  const displayVersion = resolvedMarketEntry
    ? marketDisplayVersion(resolvedMarketEntry)
    : undefined;

  const skills = pack
      ? state.skills.filter((skill) => skill.pack === pack.id)
      : [],
    servers = pack
      ? data.servers.filter((server) => server.pack === pack.id)
      : [];
  const name = pack
    ? pluginDisplayName(pack, t)
    : pluginDisplayName(resolvedMarketEntry!, t);
  const description = pack
    ? pluginDisplayDescription(
        { ...pack, description: pack.description ?? "" },
        t,
      )
    : pluginDisplayDescription(resolvedMarketEntry!, t);
  const tags = pack
    ? pluginDisplayTags(pack)
    : pluginDisplayTags(resolvedMarketEntry!);
  const problem = pack ? packErrorText(pack, t) : "";
  const packBusy = pack ? state.busy.has(`pack:${pack.id}`) : false;

  const marketCaps = displayVersion?.capabilities;
  const skillsCount = pack ? skills.length : (marketCaps?.skills ?? 0);
  const mcpCount = pack ? servers.length : (marketCaps?.mcpServers ?? 0);
  const appsCount = pack ? pack.apps.length : (marketCaps?.apps ?? 0);
  const hooksCount = pack ? pack.hooks.length : (marketCaps?.hooks ?? 0);

  // 未实现的 Apps 与 Hooks 仅在实际声明时以轻提示展示，避免空区块占满详情页。
  const unsupportedParts = [
    appsCount > 0
      ? t("capabilityCenter.packs.appsCount", { count: appsCount })
      : "",
    hooksCount > 0
      ? t("capabilityCenter.packs.hooksCount", { count: hooksCount })
      : "",
  ].filter(Boolean);

  const glyphSource = resolvePackGlyphSource(pack, resolvedMarketEntry);
  const version = pack?.version ?? displayVersion?.version ?? "";
  const developer =
    pack?.developerName ||
    resolvedMarketEntry?.author ||
    t("settings.pluginSettings.detail.unavailable");
  const sourceLabel = pack
    ? packSourceLabel(pack, t)
    : t("settings.pluginSettings.sourceMarket");

  // mono 标出版本、标识、地址这类需要原样照抄的值。
  const information: {
    id: string;
    label: string;
    value: string;
    icon?: TablerIcon;
    mono?: boolean;
  }[] = [
    {
      id: "developer",
      label: t("settings.pluginSettings.detail.developer"),
      value: developer,
    },
    {
      id: "source",
      label: t("settings.pluginSettings.detail.source"),
      value: sourceLabel,
      icon: IconPackage,
    },
    {
      id: "version",
      label: t("settings.pluginSettings.detail.version"),
      value: version || t("settings.pluginSettings.detail.unavailable"),
      mono: true,
    },
    {
      id: "pluginId",
      label: t("settings.pluginSettings.detail.pluginId"),
      value: pack?.id ?? resolvedMarketEntry!.name,
      mono: true,
    },
    ...(pack
      ? [
          {
            id: "installSource",
            label: t("settings.pluginSettings.detail.installSource"),
            value:
              pack.installedFrom?.source ||
              t("settings.pluginSettings.detail.unavailable"),
            mono: true,
          },
          {
            id: "installLocation",
            label: t("settings.pluginSettings.detail.installLocation"),
            value:
              pack.path || t("settings.pluginSettings.detail.unavailable"),
            icon: IconFolder,
            mono: true,
          },
        ]
      : []),
  ];
  // 市场条目与市场托管的包标官方来源，内置包只写「内置」。
  const officialSource =
    !pack?.builtin &&
    (!pack ||
      pack.namespace === "market" ||
      pack.installedFrom?.sourceType === "market");

  return (
    <>
      <CapabilityDetailHeader
        backLabel={t("capabilityCenter.backToPacks")}
        onBack={() => shell.backFromCapabilityDetail({ tab: "packs" })}
        title={name}
        description={
          description || t("settings.pluginSettings.detail.noDescription")
        }
        leading={
          <Glyph
            plugin={glyphSource}
            className="size-12 rounded-xl"
          />
        }
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            {version && (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                v{version}
              </span>
            )}
            <Badge tone={officialSource ? "info" : "neutral"}>
              {officialSource && (
                <IconRosetteDiscountCheckFilled aria-hidden="true" />
              )}
              {sourceLabel}
            </Badge>
            {isWithdrawn && (
              <Badge tone="warning">
                {t("capabilityCenter.packs.withdrawn")}
              </Badge>
            )}
          </div>
        }
        metadata={
          !!tags.length && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {tags.map((tag) => (
                <span key={tag}>#{tag}</span>
              ))}
            </div>
          )
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            {!pack && resolvedMarketEntry ? (
              isIncompatible ? (
                <Button size="lg" variant="secondary" disabled>
                  {t("capabilityCenter.packs.updateAppRequired")}
                </Button>
              ) : (
                <Button
                  size="lg"
                  disabled={installBusy || isInstallingThis}
                  onClick={() => void install(resolvedMarketEntry, false)}
                >
                  {isInstallingThis ? <Spinner /> : <IconDownload />}
                  {t(
                    isInstallingThis
                      ? "settings.pluginSettings.marketplace.installing"
                      : "capabilityCenter.packs.installPack",
                  )}
                </Button>
              )
            ) : (
              pack && (
                <>
                  {hasUpdate && resolvedMarketEntry?.targetVersion && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={installBusy || isInstallingThis}
                      onClick={() => void install(resolvedMarketEntry, true)}
                    >
                      {isInstallingThis ? <Spinner /> : <IconCircleArrowUp />}
                      {t("capabilityCenter.packs.updateToVersion", {
                        version: resolvedMarketEntry.targetVersion,
                      })}
                    </Button>
                  )}
                  <EnabledSwitch
                    label={t(
                      pack.enabled
                        ? "settings.pluginSettings.detail.enabled"
                        : "settings.pluginSettings.detail.disabled",
                    )}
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
                  {!pack.builtin && (
                    <RemoveButton
                      label={t("settings.pluginSettings.uninstallPlugin")}
                      busy={removal.removing}
                      onClick={removal.ask}
                    />
                  )}
                </>
              )
            )}
          </div>
        }
      />

      {problem && <Notice tone="danger" className="mt-5" title={problem} />}

      {isIncompatible && (
        <Notice
          tone="warning"
          className="mt-5"
          title={
            displayVersion?.minAppVersion
              ? t("capabilityCenter.packs.incompatibleBannerWithVersion", {
                  version: displayVersion.minAppVersion,
                })
              : t("capabilityCenter.packs.incompatibleBanner")
          }
        />
      )}

      {isWithdrawn && (
        <Notice
          tone="warning"
          className="mt-5"
          title={t("capabilityCenter.packs.withdrawnBanner")}
        />
      )}

      {isManualConflictWithMarket && !problem && (
        <Notice
          className="mt-5"
          title={t("capabilityCenter.packs.manualInstalledBanner")}
        />
      )}

      {pack && !pack.enabled && !problem && (
        <Notice
          tone="warning"
          className="mt-5"
          title={t("capabilityCenter.packs.disabledBanner")}
          action={
            <Button
              variant="ghost"
              size="sm"
              disabled={packBusy}
              onClick={() =>
                void run(
                  () => cap.setPackEnabled(pack.id, true),
                  t("settings.pluginSettings.enabledNotice", { name }),
                )
              }
            >
              {t("capabilityCenter.packs.enableNow")}
            </Button>
          }
        />
      )}

      {/* 技能分区 */}
      <section className="mt-7">
        <SectionTitle
          title={t("settings.pluginSettings.detail.skills")}
          count={skillsCount}
        />
        {pack ? (
          skills.length ? (
            <div className="settings-card mt-3">
              {skills.map((skill) => {
                const open = () =>
                  cap.navigate({
                    tab: "skills",
                    id: skill.id,
                    pack: pack.id,
                    fromPack: true,
                  });
                return (
                  <div
                    key={skill.id}
                    {...linkProps(
                      t("settings.skills.viewDetails", { name: skill.name }),
                      open,
                    )}
                    className="cap-row focus-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="cap-row-title truncate">
                          {skillDisplayName(
                            { ...skill, pluginId: pack.id },
                            t,
                          )}
                        </span>
                        <Badge className="font-mono">/{skill.name}</Badge>
                      </div>
                      <div className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
                        {skill.shortDescription ||
                          skill.description ||
                          t(
                            "settings.pluginSettings.detail.skillNoDescription",
                          )}
                      </div>
                    </div>
                    <Stop>
                      <Switch
                        checked={skill.enabled}
                        disabled={
                          !pack.enabled ||
                          packBusy ||
                          state.busy.has(`skill:${skill.id}`)
                        }
                        aria-label={t(
                          skill.enabled
                            ? "settings.disableItem"
                            : "settings.enableItem",
                          { name: skill.name },
                        )}
                        onCheckedChange={(value) =>
                          void run(
                            () => cap.setSkillEnabled(skill.id, value),
                            t(
                              value
                                ? "settings.pluginSettings.detail.skillEnabled"
                                : "settings.pluginSettings.detail.skillDisabled",
                              { name: skill.name },
                            ),
                          )
                        }
                      />
                    </Stop>
                  </div>
                );
              })}
            </div>
          ) : state.loading ? (
            <Placeholder>
              {t("settings.pluginSettings.detail.loadingSkills")}
            </Placeholder>
          ) : state.error ? (
            <Placeholder icon={IconAlertCircle} tone="destructive">
              {capabilityError(state.error, t)}
            </Placeholder>
          ) : (
            <Placeholder icon={IconSparkles}>
              {t("settings.pluginSettings.detail.noSkills")}
            </Placeholder>
          )
        ) : skillsCount > 0 ? (
          <p className="py-4 text-xs text-muted-foreground">
            {t("capabilityCenter.packs.notInstalledSkillsHint", {
              count: skillsCount,
            })}
          </p>
        ) : (
          <Placeholder icon={IconSparkles}>
            {t("settings.pluginSettings.detail.noSkills")}
          </Placeholder>
        )}
      </section>

      {/* MCP 分区：仅在包含 MCP 或市场声明 MCP 时显示，避免无意义的空区 */}
      {(mcpCount > 0 || (pack && servers.length > 0)) && (
        <section className="mt-7">
          <SectionTitle title="MCP" count={mcpCount} />
          {pack ? (
            <div className="settings-card mt-3">
              {servers.map((server) => {
                const enabled = server.config.enabled !== false,
                  status = mcpStatusDisplay(server, t);
                return (
                  <div
                    key={server.name}
                    {...linkProps(
                      t("settings.mcp.viewDetails", { name: server.name }),
                      () =>
                        cap.navigate({
                          tab: "mcp",
                          id: server.name,
                          pack: pack.id,
                          fromPack: true,
                        }),
                    )}
                    className="cap-row focus-ring"
                  >
                    <StatusDot tone={status.tone} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="cap-row-title truncate">
                          {server.name}
                        </span>
                        {/* 健康就绪行只留绿点与工具数，异常/启动中状态再显式标出徽章，减少视觉噪点。 */}
                        {server.state !== "ready" && (
                          <Badge tone={status.tone}>{status.label}</Badge>
                        )}
                        {server.state === "ready" && (
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {t("capabilityCenter.mcp.toolCount", {
                              count: server.tools.length,
                            })}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
                        {serverSummary(server, t)}
                      </div>
                    </div>
                    <Stop>
                      <Switch
                        checked={enabled}
                        disabled={
                          !pack.enabled ||
                          state.busy.has(mcpKey(server.name, pack.id))
                        }
                        aria-label={t(
                          enabled
                            ? "settings.disableItem"
                            : "settings.enableItem",
                          { name: server.name },
                        )}
                        title={
                          pack.enabled
                            ? undefined
                            : t(
                                "settings.pluginSettings.detail.enablePluginToManageMcp",
                              )
                        }
                        onCheckedChange={(value) =>
                          void run(
                            () => cap.setMcpEnabled(server.name, value, pack.id),
                            t(
                              value
                                ? "capabilityCenter.mcp.enabledNotice"
                                : "capabilityCenter.mcp.disabledNotice",
                              { name: server.name },
                            ),
                          )
                        }
                      />
                    </Stop>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-4 text-xs text-muted-foreground">
              <p>
                {t("capabilityCenter.packs.notInstalledMcpHint", {
                  count: mcpCount,
                })}
              </p>
              {!!marketCaps?.mcpServerNames?.length && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {marketCaps.mcpServerNames.map((serverName) => (
                    <Badge key={serverName} className="font-mono">
                      {serverName}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {unsupportedParts.length > 0 && (
        <Notice
          className="mt-6"
          title={t("capabilityCenter.packs.unsupportedNotice", {
            items: unsupportedParts.join(" · "),
          })}
        />
      )}

      <section className="mt-7">
        <SectionTitle title={t("settings.pluginSettings.detail.information")} />
        <dl className="cap-meta-grid mt-3">
          {information.map(({ id, label, value, icon: Icon, mono }) => (
            <div className="cap-meta-cell" key={id}>
              <dt className="cap-meta-label">
                {Icon && <Icon className="size-3.5" />}
                <span>{label}</span>
              </dt>
              <dd
                className={cn("cap-meta-value", mono && "font-mono text-xs")}
                title={value}
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {pack && removal.confirming && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("settings.pluginSettings.uninstallTitle")}
          description={t("settings.pluginSettings.uninstallQuestion", { name })}
          action={t("settings.pluginSettings.uninstall")}
          onClose={removal.cancel}
          onConfirm={() =>
            removal.confirm({
              remove: () => cap.removePack(pack.id),
              notice: t("settings.pluginSettings.uninstalledNotice", { name }),
              back: { tab: "packs" },
            })
          }
        />
      )}
    </>
  );
}

export function skillScopeLabel(scope: string | undefined, t: Translate) {
  if (scope === "user") return t("capabilityCenter.skills.scopeUser");
  if (scope === "repo") return t("capabilityCenter.skills.scopeRepo");
  if (scope === "system") return t("capabilityCenter.skills.scopeSystem");
  if (scope === "plugin") return t("capabilityCenter.skills.scopePlugin");
  if (scope === "pack") return t("capabilityCenter.skills.filters.pack");
  return t("capabilityCenter.skills.scopeUnknown");
}

function skillInvocationLabel(skill: SkillEntry, t: Translate) {
  if (skill.userInvocable && skill.modelInvocable)
    return t("capabilityCenter.skills.invocationBoth");
  if (skill.userInvocable)
    return t("capabilityCenter.skills.invocationUserOnly");
  if (skill.modelInvocable)
    return t("capabilityCenter.skills.invocationModelOnly");
  return t("capabilityCenter.skills.invocationNone");
}

/** 仅当技能对应真实本地文件（非内置、非插件内存正文）时支持在系统文件管理器中定位。 */
function canRevealSkillPath(skill: SkillEntry): boolean {
  if (skill.content !== undefined) return false;
  if (skill.scope === "system" || skill.scope === "plugin") return false;
  if (!skill.path || skill.path.startsWith("builtin:") || skill.path.startsWith("plugin:"))
    return false;
  return true;
}

export function SkillDetail({ skill }: { skill: SkillEntry }) {
  const cap = useCapabilities(),
    shell = useShell(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    removal = useRemoveFlow();
  const reader = useMemo(
      () => cap.document(skill.path, skill.content),
      [cap, skill.path, skill.content],
    ),
    text = useStore(reader.store),
    parent = packs.find((pack) => pack.id === skill.pack),
    parentDisabled = Boolean(parent && !parent.enabled),
    name = skillDisplayName({ ...skill, pluginId: skill.pack }, t),
    description = skillDisplayDescription(
      { ...skill, pluginId: skill.pack },
      t,
    );
  useEffect(() => {
    reader.activate();
    void reader.refresh();
    return () => reader.dispose();
  }, [reader]);
  const origin = skill.installedFrom,
    source = parent
      ? t("capabilityCenter.sourcePlugin", {
          name: pluginDisplayName(parent, t),
        })
      : origin?.sourceType === "git"
        ? t("capabilityCenter.skills.sourceGit")
        : origin?.sourceType === "url"
          ? t("capabilityCenter.skills.sourceUrlType")
          : origin?.sourceType === "local"
            ? t("capabilityCenter.skills.sourceLocal")
            : skillScopeLabel(skill.scope, t);

  async function copy(value: string, noticeText: string) {
    try {
      await app.content.copy(value);
      app.foundation.notices.showNotice("success", noticeText);
    } catch {
      // 剪贴板不可用时静默忽略，不打断浏览。
    }
  }

  return (
    <>
      <CapabilityDetailHeader
        backLabel={
          parent && state.location.fromPack !== false
            ? t("capabilityCenter.backToTarget", {
                name: pluginDisplayName(parent, t),
              })
            : t("capabilityCenter.backToSkills")
        }
        onBack={() =>
          shell.backFromCapabilityDetail(
            parent && state.location.fromPack !== false
              ? { tab: "packs", id: parent.id }
              : { tab: "skills" },
          )
        }
        title={name}
        description={description || t("capabilityCenter.skills.noDescription")}
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge className="font-mono">/{skill.name}</Badge>
            {parent ? (
              <SourceLink
                onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
              >
                {t("capabilityCenter.sourcePlugin", {
                  name: pluginDisplayName(parent, t),
                })}
              </SourceLink>
            ) : (
              <Badge tone={skill.scope === "repo" ? "info" : "neutral"}>
                {skillScopeLabel(skill.scope, t)}
              </Badge>
            )}
          </div>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            {skill.userInvocable && (
              <Button
                variant="outline"
                onClick={() =>
                  void copy(
                    `/${skill.name}`,
                    t("capabilityCenter.skills.commandCopied", {
                      name: skill.name,
                    }),
                  )
                }
              >
                <IconCopy />
                {t("capabilityCenter.skills.copyCommand", {
                  name: skill.name,
                })}
              </Button>
            )}
            <EnabledSwitch
              label={t(
                skill.enabled && !parentDisabled
                  ? "capabilityCenter.enabled"
                  : "capabilityCenter.disabled",
              )}
              checked={skill.enabled}
              disabled={parentDisabled || state.busy.has(`skill:${skill.id}`)}
              aria-label={t(
                skill.enabled ? "settings.disableItem" : "settings.enableItem",
                { name },
              )}
              onCheckedChange={(value) =>
                void run(
                  () => cap.setSkillEnabled(skill.id, value),
                  t(
                    value
                      ? "capabilityCenter.skills.enabledNotice"
                      : "capabilityCenter.skills.disabledNotice",
                    { name },
                  ),
                )
              }
            />
            {skill.uninstallable && (
              <RemoveButton
                label={t("capabilityCenter.skills.uninstall")}
                busy={removal.removing}
                onClick={removal.ask}
              />
            )}
          </div>
        }
      />

      {skill.shadowedBy && (
        <Notice
          tone="warning"
          className="mt-5"
          title={t("capabilityCenter.skills.shadowedBy", {
            path: skill.shadowedBy,
          })}
        />
      )}

      {parentDisabled && parent && (
        <Notice
          tone="warning"
          className="mt-5"
          title={t("capabilityCenter.packs.disabledBanner")}
          action={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
            >
              {pluginDisplayName(parent, t)}
            </Button>
          }
        />
      )}

      {/* 3 等分纯白元数据条：与设置页额度卡片和 FeatureStats 同源，把黄金首屏留给 SKILL.md 正文。 */}
      <section className="cap-stat-strip mt-5">
        <StatCell label={t("capabilityCenter.skills.source")}>
          <div className="mt-1 truncate text-xs font-medium text-foreground">
            {source}
            {origin?.source && ` · ${origin.source}`}
          </div>
        </StatCell>
        <StatCell label={t("capabilityCenter.skills.invocation")}>
          <div className="mt-1 truncate text-xs font-medium text-foreground">
            {skillInvocationLabel(skill, t)}
          </div>
        </StatCell>
        <StatCell label={t("capabilityCenter.skills.location")}>
          <button
            type="button"
            className="cap-stat-copy focus-ring mt-1"
            title={skill.path}
            onClick={() =>
              void copy(skill.path, t("capabilityCenter.skills.pathCopied"))
            }
          >
            <span className="truncate">{skill.path}</span>
            <IconCopy className="size-3 shrink-0" aria-hidden="true" />
          </button>
        </StatCell>
      </section>

      <section className="mt-7">
        <SectionTitle
          title={t("capabilityCenter.skills.instructions")}
          action={
            canRevealSkillPath(skill) && (
              <Button
                variant="link"
                size="sm"
                onClick={() => void app.content.revealFile(skill.path)}
              >
                <IconFolderOpen />
                {t("capabilityCenter.skills.openInFolder")}
              </Button>
            )
          }
        />
        {text.loading ? (
          <div className="flex min-h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="md" />
            {t("capabilityCenter.skills.loadingDocument")}
          </div>
        ) : text.error ? (
          <Notice
            tone="danger"
            className="mt-3"
            title={capabilityError(text.error, t)}
          />
        ) : (
          <div className="cap-doc-card mt-3">
            <Markdown trusted source={stripFrontMatter(text.data ?? "")} />
          </div>
        )}
      </section>
      {removal.confirming && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("capabilityCenter.skills.uninstallTitle")}
          description={t("capabilityCenter.skills.uninstallDescription", {
            name,
          })}
          action={t("capabilityCenter.skills.uninstall")}
          onClose={removal.cancel}
          onConfirm={() =>
            removal.confirm({
              remove: () => cap.removeSkill(skill),
              notice: t("capabilityCenter.skills.uninstalledNotice", { name }),
              back: { tab: "skills" },
            })
          }
        />
      )}
    </>
  );
}

function approvalBadgeMeta(
  mode: McpToolInfo["approvalMode"],
  t: Translate,
): { label: string; tone: BadgeTone } {
  if (mode === "approve")
    return { label: t("capabilityCenter.mcp.approval.approve"), tone: "success" };
  if (mode === "prompt")
    return { label: t("capabilityCenter.mcp.approval.prompt"), tone: "warning" };
  return { label: t("capabilityCenter.mcp.approval.auto"), tone: "neutral" };
}

type McpDetailTab = "tools" | "resources" | "config";

export function McpDetail({ server }: { server: McpServerEntry }) {
  const cap = useCapabilities(),
    shell = useShell(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    removal = useRemoveFlow(),
    [details, setDetails] = useState(false),
    [activeTab, setActiveTab] = useState<McpDetailTab>("tools"),
    [toolQuery, setToolQuery] = useState("");
  const parent = packs.find((pack) => pack.id === server.pack),
    parentDisabled = Boolean(parent && !parent.enabled),
    reader = useMemo(
      () => cap.resources(server.name),
      [cap, server.name, server.pack],
    ),
    resources = useStore(reader.store),
    busy = state.busy.has(mcpKey(server.name, server.pack)),
    retrying = state.busy.has("reload:mcp"),
    oauthPending = !!state.oauth[server.name]?.pending,
    title = serverTitle(server),
    enabled = server.config.enabled !== false,
    failed = server.state === "failed",
    status = mcpStatusDisplay(server, t),
    isHttp = server.config.url !== undefined,
    // 能力包服务器被同名覆盖时不向公开资源入口传同名项，否则会读到独立服务器的资源。
    live = server.state === "ready" && !server.shadowed;

  useEffect(() => {
    reader.activate();
    if (live) void reader.refresh();
    return () => reader.dispose();
  }, [reader, live]);

  const list = live ? resources.data : undefined,
    items = list?.resources ?? [],
    templates = list?.resourceTemplates ?? [],
    resourceTotal = items.length + templates.length,
    endpoint =
      server.config.url !== undefined
        ? displayUrl(server.config.url)
        : configSummary(server.config) || server.config.command || "",
    description =
      server.serverInfo?.description ||
      (server.pack ? serverSummary(server, t) : "") ||
      t("capabilityCenter.mcp.noDescription");

  const toolKeyword = toolQuery.trim().toLowerCase(),
    filteredTools = toolKeyword
      ? server.tools.filter((tool) =>
          [tool.title, tool.name, tool.publicName, tool.description]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(toolKeyword),
        )
      : server.tools;

  async function copyError() {
    if (!server.error) return;
    try {
      await app.content.copy(server.error);
      app.foundation.notices.showNotice("success", t("capabilityCenter.mcp.copied"));
    } catch {
      // 剪贴板不可用时不打断排查。
    }
  }

  const tabs: { id: McpDetailTab; label: string; count?: number }[] = [
    {
      id: "tools",
      label: t("capabilityCenter.mcp.tabs.tools"),
      count: server.tools.length,
    },
    {
      id: "resources",
      label: t("capabilityCenter.mcp.tabs.resources"),
      count: resourceTotal,
    },
    { id: "config", label: t("capabilityCenter.mcp.tabs.config") },
  ];

  return (
    <>
      <CapabilityDetailHeader
        backLabel={
          parent && state.location.fromPack !== false
            ? t("capabilityCenter.backToTarget", {
                name: pluginDisplayName(parent, t),
              })
            : t("capabilityCenter.backToMcp")
        }
        onBack={() =>
          shell.backFromCapabilityDetail(
            parent && state.location.fromPack !== false
              ? { tab: "packs", id: parent.id }
              : { tab: "mcp" },
          )
        }
        title={title}
        description={description}
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge className="font-mono">{isHttp ? "HTTP" : "STDIO"}</Badge>
            <Badge tone={status.tone}>
              <StatusDot tone={status.tone} />
              {status.label}
            </Badge>
            {parent && (
              <SourceLink
                onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
              >
                {t("capabilityCenter.sourcePlugin", {
                  name: pluginDisplayName(parent, t),
                })}
              </SourceLink>
            )}
          </div>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            {server.authStatus === "notLoggedIn" && (
              <Button
                variant="outline"
                disabled={oauthPending}
                onClick={() => void run(() => cap.login(server.name))}
              >
                {oauthPending ? <Spinner /> : <IconKey />}
                {t("settings.mcp.login")}
              </Button>
            )}
            {!server.pack && (
              <Button
                variant="outline"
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
            <EnabledSwitch
              label={t(
                enabled && !parentDisabled
                  ? "capabilityCenter.enabled"
                  : "capabilityCenter.disabled",
              )}
              checked={enabled}
              disabled={parentDisabled || busy}
              aria-label={t(
                enabled ? "settings.disableItem" : "settings.enableItem",
                { name: title },
              )}
              title={
                parentDisabled
                  ? t("settings.pluginSettings.detail.enablePluginToManageMcp")
                  : undefined
              }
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
            {!server.pack && (
              <RemoveButton
                label={t("common.delete")}
                busy={removal.removing}
                onClick={removal.ask}
              />
            )}
          </div>
        }
      />

      {failed && (
        <div className="mt-5 grid gap-2">
          <Notice
            tone={status.needsLogin ? "warning" : "danger"}
            title={t(
              status.needsLogin
                ? "capabilityCenter.mcp.needsLogin"
                : "capabilityCenter.mcp.startupFailed",
            )}
            action={
              status.needsLogin ? (
                <Button
                  disabled={oauthPending}
                  onClick={() => void run(() => cap.login(server.name))}
                >
                  {oauthPending ? <Spinner /> : <IconKey />}
                  {t("settings.mcp.login")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  disabled={retrying}
                  onClick={() => void run(() => cap.reloadMcp())}
                >
                  {retrying ? <Spinner /> : <IconRefresh />}
                  {t(
                    retrying
                      ? "capabilityCenter.mcp.retrying"
                      : "capabilityCenter.mcp.retry",
                  )}
                </Button>
              )
            }
          >
            {t(
              status.needsLogin
                ? "capabilityCenter.mcp.needsLoginDesc"
                : "capabilityCenter.mcp.startupFailedDesc",
            )}
          </Notice>
          {server.error && (
            <>
              <div className="flex items-center justify-between">
                <Button
                  variant="ghost"
                  size="xs"
                  aria-expanded={details}
                  onClick={() => setDetails(!details)}
                >
                  <IconChevronDown className={cn(details && "rotate-180")} />
                  {t("capabilityCenter.mcp.errorDetails")}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void copyError()}
                >
                  <IconCopy />
                  {t("capabilityCenter.mcp.copyError")}
                </Button>
              </div>
              {details && (
                <div className="max-h-64 overflow-y-auto rounded-lg border border-border/70 bg-background p-3 font-mono text-xs text-foreground">
                  <pre className="whitespace-pre-wrap break-all leading-relaxed">
                    {server.error}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 内容区标签切换面板：Tabs 自带标签与面板的关联和方向键移动。 */}
      <Tabs
        className="mt-5"
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as McpDetailTab)}
      >
        <TabsList aria-label={title}>
          {tabs.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>

        {/* 工具面板 */}
        <TabsContent value="tools" className="mt-4">
          {server.tools.length > 0 ? (
            <>
              <SearchInput
                variant="surface"
                size="sm"
                containerClassName="mb-3 max-w-sm"
                value={toolQuery}
                aria-label={t("capabilityCenter.mcp.searchTools", {
                  count: server.tools.length,
                })}
                placeholder={t("capabilityCenter.mcp.searchTools", {
                  count: server.tools.length,
                })}
                onValueChange={setToolQuery}
                clearLabel={t("common.clear")}
              />
              {filteredTools.length ? (
                <div className="settings-card">
                  {filteredTools.map((tool) => {
                    const approval = approvalBadgeMeta(tool.approvalMode, t);
                    return (
                      <div
                        key={tool.name}
                        className="flex items-start justify-between gap-4 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="cap-row-title">
                              {tool.title || tool.name}
                            </span>
                            <span className="truncate font-mono text-xs text-muted-foreground">
                              {tool.publicName || tool.name}
                            </span>
                          </div>
                          {tool.description && (
                            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                              {tool.description}
                            </p>
                          )}
                        </div>
                        <Badge tone={approval.tone} className="mt-0.5">
                          {approval.label}
                        </Badge>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <Placeholder icon={IconTool}>
                  {t("capabilityCenter.mcp.noToolMatches")}
                </Placeholder>
              )}
            </>
          ) : failed ? (
            <Placeholder icon={IconAlertTriangle} tone="destructive">
              {t("capabilityCenter.mcp.toolsLoadFailed")}
            </Placeholder>
          ) : (
            <Placeholder icon={IconTool}>
              {t("capabilityCenter.mcp.noTools")}
            </Placeholder>
          )}
        </TabsContent>

      {/* 资源面板 */}
        <TabsContent value="resources" className="mt-4">
          {items.length || templates.length ? (
            <div className="settings-card">
              {[
                ...items.map((item) => ({ name: item.name, address: item.uri })),
                ...templates.map((item) => ({
                  name: item.name,
                  address: item.uriTemplate,
                })),
              ].map((item) => (
                <div
                  key={item.address}
                  className="flex items-center gap-3 px-4 py-3"
                >
                  <IconPlug className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="cap-row-title truncate">
                      {item.name || item.address}
                    </div>
                    <div className="truncate font-mono text-xs text-muted-foreground">
                      {item.address}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : failed ? (
            <Placeholder icon={IconAlertTriangle} tone="destructive">
              {t("capabilityCenter.mcp.resourcesLoadFailed")}
            </Placeholder>
          ) : (
            <Placeholder icon={IconPlug}>
              {t("capabilityCenter.mcp.noResources")}
            </Placeholder>
          )}
        </TabsContent>

      {/* 连接与配置面板：统一使用 2 列纯白发丝线网格卡，与插件/能力包详情同源。 */}
        <TabsContent value="config" className="mt-4">
          <dl className="cap-meta-grid">
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.transport")}
              </dt>
              <dd className="cap-meta-value">
                {t(
                  isHttp
                    ? "capabilityCenter.mcp.transportHttp"
                    : "capabilityCenter.mcp.transportStdio",
                )}
              </dd>
            </div>
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.endpoint")}
              </dt>
              <dd className="cap-meta-value font-mono text-xs" title={endpoint || undefined}>
                {endpoint || "—"}
              </dd>
            </div>
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.version")}
              </dt>
              <dd className="cap-meta-value font-mono text-xs">
                {server.serverInfo?.version || "—"}
              </dd>
            </div>
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.authentication")}
              </dt>
              <dd className="cap-meta-value">
                {t(authLabelKey(server.authStatus))}
              </dd>
            </div>
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.source")}
              </dt>
              <dd className="cap-meta-value">
                {parent ? (
                  <Button
                    variant="link"
                    size="xs"
                    className="-ml-2"
                    onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
                  >
                    {t("capabilityCenter.mcp.sourcePackReadonly", {
                      name: pluginDisplayName(parent, t),
                    })}
                  </Button>
                ) : (
                  t("capabilityCenter.mcp.sourceCustom")
                )}
              </dd>
            </div>
          </dl>
        </TabsContent>
      </Tabs>

      {removal.confirming && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("settings.mcp.deleteConfirmTitle")}
          description={t("settings.mcp.deleteConfirmDescription", {
            name: title,
          })}
          action={t("common.delete")}
          onClose={removal.cancel}
          onConfirm={() =>
            removal.confirm({
              remove: () => cap.removeMcp(server.name),
              notice: t("capabilityCenter.mcp.deletedNotice", {
                name: server.name,
              }),
              back: { tab: "mcp" },
            })
          }
        />
      )}
    </>
  );
}
