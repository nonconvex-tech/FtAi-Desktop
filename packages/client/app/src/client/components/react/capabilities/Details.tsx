import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconBox,
  IconCheck,
  IconChevronDown,
  IconCircleArrowUp,
  IconCopy,
  IconDownload,
  IconFolder,
  IconFolderOpen,
  IconKey,
  IconLoader2,
  IconPackage,
  IconPencil,
  IconPlug,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTool,
  IconTrash,
  type TablerIcon,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { PackEntry } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type {
  McpServerEntry,
  McpToolInfo,
} from "@/services/mcp.service";
import { capabilityError } from "@/stores/react/capabilities";
import {
  pluginDisplayName,
  pluginDisplayDescription,
  pluginDisplayTags,
} from "@/lib/plugin-presentation";
import {
  skillDisplayName,
  skillDisplayDescription,
} from "@/lib/skill-presentation";
import { cn } from "@ftai/design-system";
import {
  authLabelKey,
  configSummary,
  displayUrl,
  serverTitle,
  stateLabelKey,
} from "../../app/mcp/mcp-presentation";
import { Button } from "@ftai/design-system";
import { Input } from "../ui/Input";
import { PageHeading } from "../ui/PageHeading";
import { Switch } from "../ui/Switch";
import { Markdown } from "../chat/Markdown";
import {
  Confirmation,
  Glyph,
  STICKY_HEADING,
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
  type StatusTone,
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

/** 根据 MCP 运行状态与认证状态计算语义指示灯、徽章文案与语义色调（列表与详情共用）。 */
export function mcpStatusDisplay(
  server: Pick<McpServerEntry, "state" | "authStatus">,
  t: Translate,
): { dotClass: string; tone: StatusTone; label: string; needsLogin: boolean } {
  if (server.state === "ready") {
    return {
      dotClass: "bg-status-online",
      tone: "success",
      label: t(stateLabelKey(server)),
      needsLogin: false,
    };
  }
  if (server.state === "starting") {
    return {
      dotClass: "bg-status-pending",
      tone: "info",
      label: t(stateLabelKey(server)),
      needsLogin: false,
    };
  }
  if (server.state === "failed") {
    if (server.authStatus === "notLoggedIn") {
      return {
        dotClass: "bg-status-pending",
        tone: "warning",
        label: t("capabilityCenter.mcp.needsLogin"),
        needsLogin: true,
      };
    }
    return {
      dotClass: "bg-status-error",
      tone: "destructive",
      label: t(stateLabelKey(server)),
      needsLogin: false,
    };
  }
  return {
    dotClass: "bg-status-idle",
    tone: "neutral",
    label: t(stateLabelKey(server)),
    needsLogin: false,
  };
}

/** 开关与其前面的「已启用 / 已停用」文字。 */
export function EnabledSwitch({
  label,
  className,
  ...props
}: Parameters<typeof Switch>[0] & { label: string }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-sm text-muted-foreground",
        className,
      )}
    >
      <span>{label}</span>
      <Switch {...props} />
    </div>
  );
}
/** 只有图标的删除类按钮：灰色、悬停变红，进行中换成旋转图标。 */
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
      size="lg"
      className="group"
      disabled={busy}
      onClick={onClick}
      icon={
        busy ? (
          <IconLoader2 className="size-4 animate-spin" />
        ) : (
          <IconTrash className="size-4 text-muted-foreground group-hover:text-destructive" />
        )
      }
    />
  );
}
/** 详情页里的空态与失败态：占位高度一致，带底部分隔线。 */
export function Placeholder({
  icon: PlaceholderIcon,
  tone = "muted",
  height = "min-h-24",
  children,
}: {
  icon?: TablerIcon;
  tone?: "muted" | "destructive";
  height?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 border-b border-border/50 text-sm",
        height,
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {PlaceholderIcon && <PlaceholderIcon className="size-5 shrink-0" />}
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
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    data = useStore(app.composer.store),
    market = useStore(cap.market.store),
    run = useCapabilityAction(),
    [remove, setRemove] = useState(false),
    [removing, setRemoving] = useState(false),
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
      <div className="pt-12 text-sm text-muted-foreground">
        <IconLoader2 className="mr-2 inline size-4 animate-spin" />
        {t("settings.pluginSettings.loadingEllipsis")}
      </div>
    ) : (
      <div className="pt-12">
        <Placeholder icon={IconBox}>
          <span>{t("capabilityCenter.packs.notFound")}</span>
          <Button
            variant="ghost"
            size="lg"
            className="h-7 rounded-full text-xs"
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
  const hasUpdate = Boolean(
    pack &&
      resolvedMarketEntry?.managedByMarket &&
      resolvedMarketEntry.installedId === pack.id &&
      marketState?.status === "updateAvailable" &&
      resolvedMarketEntry.targetVersion,
  );
  const isWithdrawn = Boolean(
    pack &&
      resolvedMarketEntry?.managedByMarket &&
      resolvedMarketEntry.installedId === pack.id &&
      resolvedMarketEntry.installedWithdrawn,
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

  const information = [
    {
      id: "developer",
      label: t("settings.pluginSettings.detail.developer"),
      value: developer,
    },
    {
      id: "source",
      label: t("settings.pluginSettings.detail.source"),
      value: sourceLabel,
    },
    {
      id: "version",
      label: t("settings.pluginSettings.detail.version"),
      value: version || t("settings.pluginSettings.detail.unavailable"),
    },
    {
      id: "pluginId",
      label: t("settings.pluginSettings.detail.pluginId"),
      value: pack?.id ?? resolvedMarketEntry!.name,
    },
    ...(pack
      ? [
          {
            id: "installSource",
            label: t("settings.pluginSettings.detail.installSource"),
            value:
              pack.installedFrom?.source ||
              t("settings.pluginSettings.detail.unavailable"),
          },
          {
            id: "installLocation",
            label: t("settings.pluginSettings.detail.installLocation"),
            value:
              pack.path || t("settings.pluginSettings.detail.unavailable"),
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeading
        className={STICKY_HEADING}
        title={name}
        description={
          description || t("settings.pluginSettings.detail.noDescription")
        }
        leading={
          <Glyph
            plugin={glyphSource}
            className={cn(
              "size-12 rounded-2xl",
              pack && !pack.enabled && "opacity-55",
            )}
          />
        }
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            {version && (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                v{version}
              </span>
            )}
            {pack?.builtin ? (
              <StatusBadge tone="neutral">
                {t("settings.pluginSettings.sourceBuiltin")}
              </StatusBadge>
            ) : (
              <StatusBadge tone="primary">{sourceLabel}</StatusBadge>
            )}
            {isWithdrawn && (
              <StatusBadge tone="warning">
                {t("capabilityCenter.packs.withdrawn")}
              </StatusBadge>
            )}
            {hasUpdate && resolvedMarketEntry?.targetVersion && (
              <StatusBadge tone="success">
                v{resolvedMarketEntry.targetVersion}
              </StatusBadge>
            )}
          </div>
        }
        metadata={
          !!tags.length && (
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center rounded-md bg-secondary px-2 py-0.5 text-xs text-muted-foreground"
                >
                  #{tag}
                </span>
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
                  variant="primary"
                  size="lg"
                  className="gap-1.5"
                  disabled={installBusy || isInstallingThis}
                  onClick={() => void install(resolvedMarketEntry, false)}
                >
                  {isInstallingThis ? (
                    <IconLoader2 className="size-4 animate-spin" />
                  ) : (
                    <IconDownload className="size-4" />
                  )}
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
                      variant="primary"
                      size="lg"
                      className="gap-1.5"
                      disabled={installBusy || isInstallingThis}
                      onClick={() => void install(resolvedMarketEntry, true)}
                    >
                      {isInstallingThis ? (
                        <IconLoader2 className="size-4 animate-spin" />
                      ) : (
                        <IconCircleArrowUp className="size-4" />
                      )}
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
                      busy={removing}
                      onClick={() => setRemove(true)}
                    />
                  )}
                </>
              )
            )}
          </div>
        }
      />

      {problem && (
        <div
          role="alert"
          className="mt-5 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
        >
          <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{problem}</span>
        </div>
      )}

      {isIncompatible && (
        <div className="mt-5 flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning">
          <IconAlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>
            {displayVersion?.minAppVersion
              ? t("capabilityCenter.packs.incompatibleBannerWithVersion", {
                  version: displayVersion.minAppVersion,
                })
              : t("capabilityCenter.packs.incompatibleBanner")}
          </span>
        </div>
      )}

      {isWithdrawn && (
        <div className="mt-5 flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning">
          <IconAlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{t("capabilityCenter.packs.withdrawnBanner")}</span>
        </div>
      )}

      {isManualConflictWithMarket && !problem && (
        <div className="mt-5 rounded-xl border border-border/60 bg-card/60 px-4 py-3 text-xs text-muted-foreground">
          {t("capabilityCenter.packs.manualInstalledBanner")}
        </div>
      )}

      {pack && !pack.enabled && !problem && (
        <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning">
          <span>{t("capabilityCenter.packs.disabledBanner")}</span>
          <Button
            variant="ghost"
            size="md"
            className="shrink-0 text-warning hover:bg-warning/15 hover:text-warning"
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
        </div>
      )}

      {/* 技能分区 */}
      <section className="mt-8">
        <SectionTitle
          title={t("settings.pluginSettings.detail.skills")}
          count={skillsCount}
        />
        {pack ? (
          skills.length ? (
            <div className="mt-3 divide-y divide-border/60 overflow-hidden rounded-surface border border-border/70 bg-card">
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
                    className={cn(
                      "soft-ring flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-accent/35 focus-visible:soft-ring-active",
                      !pack.enabled && "opacity-65",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="truncate text-sm font-medium">
                          {skillDisplayName(
                            { ...skill, pluginId: pack.id },
                            t,
                          )}
                        </span>
                        <span className="rounded-md border border-border/60 bg-background px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                          /{skill.name}
                        </span>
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
            <div className="flex min-h-20 items-center gap-2 border-b border-border/50 text-sm text-destructive">
              <IconAlertCircle className="size-4 shrink-0" />
              {capabilityError(state.error, t)}
            </div>
          ) : (
            <Placeholder icon={IconSparkles} height="min-h-20">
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
          <Placeholder icon={IconSparkles} height="min-h-20">
            {t("settings.pluginSettings.detail.noSkills")}
          </Placeholder>
        )}
      </section>

      {/* MCP 分区：仅在包含 MCP 或市场声明 MCP 时显示，避免无意义的空区 */}
      {(mcpCount > 0 || (pack && servers.length > 0)) && (
        <section className="mt-8">
          <SectionTitle title="MCP" count={mcpCount} />
          {pack ? (
            <div className="mt-3 divide-y divide-border/60 overflow-hidden rounded-surface border border-border/70 bg-card">
              {servers.map((server) => {
                const enabled = server.config.enabled !== false,
                  status = mcpStatusDisplay(server, t),
                  transport = server.config.url !== undefined ? "HTTP" : "STDIO";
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
                    className={cn(
                      "soft-ring flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-accent/35 focus-visible:soft-ring-active",
                      !pack.enabled && "opacity-65",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn("size-2 shrink-0 rounded-full", status.dotClass)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {server.name}
                        </span>
                        <span className="rounded-md border border-border/60 bg-background px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                          {transport}
                        </span>
                        <StatusBadge tone={status.tone}>
                          {status.label}
                        </StatusBadge>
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
                          state.busy.has(
                            `mcp:${JSON.stringify([pack.id, server.name])}`,
                          )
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
                    <span
                      key={serverName}
                      className="rounded-md border border-border/60 bg-card px-2 py-0.5 font-mono text-xs text-foreground/85"
                    >
                      {serverName}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {unsupportedParts.length > 0 && (
        <div className="mt-6 rounded-xl border border-border/60 bg-card/60 px-4 py-3 text-xs text-muted-foreground">
          {t("capabilityCenter.packs.unsupportedNotice", {
            items: unsupportedParts.join(" · "),
          })}
        </div>
      )}

      <section className="mt-8">
        <SectionTitle title={t("settings.pluginSettings.detail.information")} />
        <dl className="mt-3 grid grid-cols-1 gap-x-8 gap-y-3 rounded-surface border border-border/70 bg-card p-4 text-xs sm:grid-cols-2">
          {information.map((row) => (
            <div className="flex items-baseline justify-between gap-4" key={row.id}>
              <dt className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                {row.id === "source" && <IconPackage className="size-3.5" />}
                {row.id === "installLocation" && (
                  <IconFolder className="size-3.5" />
                )}
                <span>{row.label}</span>
              </dt>
              <dd className="min-w-0 truncate font-mono text-foreground/85" title={row.value}>
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {pack && remove && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("settings.pluginSettings.uninstallTitle")}
          description={t("settings.pluginSettings.uninstallQuestion", { name })}
          action={t("settings.pluginSettings.uninstall")}
          onClose={() => setRemove(false)}
          onConfirm={() => {
            // 确认即关闭，卸载在后台进行，标题区按钮显示进行中。
            setRemove(false);
            setRemoving(true);
            void run(async () => {
              const location = cap.store.getState().location;
              await cap.removePack(pack.id);
              app.foundation.notices.showNotice(
                "success",
                t("settings.pluginSettings.uninstalledNotice", { name }),
              );
              if (cap.store.getState().location === location)
                cap.navigate({ tab: "packs" });
            }).finally(() => setRemoving(false));
          }}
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
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    [remove, setRemove] = useState(false),
    [removing, setRemoving] = useState(false);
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
      <PageHeading
        className={STICKY_HEADING}
        title={name}
        description={description || t("capabilityCenter.skills.noDescription")}
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md border border-border/60 bg-card px-2 py-0.5 font-mono text-xs text-muted-foreground">
              /{skill.name}
            </span>
            {parent ? (
              <button
                type="button"
                className="soft-ring inline-flex cursor-pointer items-center rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-link hover:underline focus-visible:soft-ring-active"
                onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
              >
                {t("capabilityCenter.sourcePlugin", {
                  name: pluginDisplayName(parent, t),
                })}
              </button>
            ) : (
              <StatusBadge tone={skill.scope === "repo" ? "primary" : "neutral"}>
                {skillScopeLabel(skill.scope, t)}
              </StatusBadge>
            )}
          </div>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            {skill.userInvocable && (
              <Button
                variant="outline"
                size="lg"
                className="h-8 gap-1.5 text-xs"
                onClick={() =>
                  void copy(
                    `/${skill.name}`,
                    t("capabilityCenter.skills.commandCopied", {
                      name: skill.name,
                    }),
                  )
                }
              >
                <IconCopy className="size-3.5" />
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
                busy={removing}
                onClick={() => setRemove(true)}
              />
            )}
          </div>
        }
      />

      {skill.shadowedBy && (
        <div
          role="alert"
          className="mt-5 flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning"
        >
          <IconAlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="break-all">
            {t("capabilityCenter.skills.shadowedBy", {
              path: skill.shadowedBy,
            })}
          </span>
        </div>
      )}

      {parentDisabled && parent && (
        <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning">
          <span>{t("capabilityCenter.packs.disabledBanner")}</span>
          <Button
            variant="ghost"
            size="md"
            className="shrink-0 text-warning hover:bg-warning/15 hover:text-warning"
            onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
          >
            {pluginDisplayName(parent, t)}
          </Button>
        </div>
      )}

      {/* 顶部紧凑单行元数据条：把黄金首屏留给 SKILL.md 说明正文 */}
      <section className="mt-6 grid grid-cols-1 gap-3 rounded-surface border border-border/70 bg-card px-4 py-3 text-xs sm:grid-cols-3">
        <div className="min-w-0">
          <div className="text-muted-foreground">
            {t("capabilityCenter.skills.source")}
          </div>
          <div className="mt-0.5 truncate font-medium text-foreground">
            {source}
            {origin?.source && ` · ${origin.source}`}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-muted-foreground">
            {t("capabilityCenter.skills.invocation")}
          </div>
          <div className="mt-0.5 truncate font-medium text-foreground">
            {skillInvocationLabel(skill, t)}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-muted-foreground">
            {t("capabilityCenter.skills.location")}
          </div>
          <button
            type="button"
            className="soft-ring mt-0.5 block max-w-full cursor-pointer truncate text-left font-mono text-foreground/85 hover:underline focus-visible:soft-ring-active"
            title={skill.path}
            onClick={() =>
              void copy(skill.path, t("capabilityCenter.skills.pathCopied"))
            }
          >
            {skill.path}
          </button>
        </div>
      </section>

      <section className="mt-7">
        <SectionTitle
          title={t("capabilityCenter.skills.instructions")}
          action={
            canRevealSkillPath(skill) && (
              <Button
                variant="ghost"
                size="md"
                className="gap-1.5 text-xs text-link hover:text-link"
                onClick={() => void app.content.revealFile(skill.path)}
              >
                <IconFolderOpen className="size-3.5" />
                {t("capabilityCenter.skills.openInFolder")}
              </Button>
            )
          }
        />
        {text.loading ? (
          <div className="flex min-h-32 items-center justify-center text-sm text-muted-foreground">
            <IconLoader2 className="mr-2 size-4 animate-spin" />
            {t("capabilityCenter.skills.loadingDocument")}
          </div>
        ) : text.error ? (
          <div className="py-6 text-sm text-destructive">
            {capabilityError(text.error, t)}
          </div>
        ) : (
          <div className="mt-4 rounded-surface border border-border/70 bg-card/60 p-5">
            <Markdown
              trusted
              source={(text.data ?? "").replace(
                /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/,
                "",
              )}
            />
          </div>
        )}
      </section>
      {remove && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("capabilityCenter.skills.uninstallTitle")}
          description={t("capabilityCenter.skills.uninstallDescription", {
            name,
          })}
          action={t("capabilityCenter.skills.uninstall")}
          onClose={() => setRemove(false)}
          onConfirm={() => {
            setRemove(false);
            setRemoving(true);
            void run(async () => {
              const location = cap.store.getState().location;
              await cap.removeSkill(skill);
              app.foundation.notices.showNotice(
                "success",
                t("capabilityCenter.skills.uninstalledNotice", { name }),
              );
              if (cap.store.getState().location === location)
                cap.navigate({ tab: "skills" });
            }).finally(() => setRemoving(false));
          }}
        />
      )}
    </>
  );
}

function approvalBadgeMeta(
  mode: McpToolInfo["approvalMode"],
  t: Translate,
): { label: string; tone: StatusTone } {
  if (mode === "approve")
    return { label: t("capabilityCenter.mcp.approval.approve"), tone: "success" };
  if (mode === "prompt")
    return { label: t("capabilityCenter.mcp.approval.prompt"), tone: "warning" };
  return { label: t("capabilityCenter.mcp.approval.auto"), tone: "neutral" };
}

type McpDetailTab = "tools" | "resources" | "config";

export function McpDetail({ server }: { server: McpServerEntry }) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    [remove, setRemove] = useState(false),
    [removing, setRemoving] = useState(false),
    [details, setDetails] = useState(false),
    [copied, setCopied] = useState(false),
    [activeTab, setActiveTab] = useState<McpDetailTab>("tools"),
    [toolQuery, setToolQuery] = useState("");
  const parent = packs.find((pack) => pack.id === server.pack),
    parentDisabled = Boolean(parent && !parent.enabled),
    reader = useMemo(
      () => cap.resources(server.name),
      [cap, server.name, server.pack],
    ),
    resources = useStore(reader.store),
    busy = state.busy.has(`mcp:${JSON.stringify([server.pack, server.name])}`),
    retrying = state.busy.has("reload:mcp"),
    oauthPending = !!state.oauth[server.name]?.pending,
    title = serverTitle(server),
    enabled = server.config.enabled !== false,
    failed = server.state === "failed",
    status = mcpStatusDisplay(server, t),
    transport = server.config.url !== undefined ? "HTTP" : "STDIO",
    copiedTimer = useRef<ReturnType<typeof setTimeout>>();

  // 能力包服务器被同名覆盖时不向公开资源入口传同名项，否则会读到独立服务器的资源。
  useEffect(() => {
    reader.activate();
    if (server.state === "ready" && !server.shadowed) void reader.refresh();
    return () => reader.dispose();
  }, [reader, server.state, server.shadowed]);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const list =
      server.state === "ready" && !server.shadowed ? resources.data : undefined,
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
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用时不打断排查，按钮保持原样。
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
      <PageHeading
        className={STICKY_HEADING}
        title={title}
        description={description}
        titleSuffix={
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md border border-border/60 bg-card px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {transport}
            </span>
            <StatusBadge tone={status.tone}>
              <span
                aria-hidden="true"
                className={cn("size-1.5 shrink-0 rounded-full", status.dotClass)}
              />
              {status.label}
            </StatusBadge>
            {parent && (
              <button
                type="button"
                className="soft-ring inline-flex cursor-pointer items-center rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-link hover:underline focus-visible:soft-ring-active"
                onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
              >
                {t("capabilityCenter.sourcePlugin", {
                  name: pluginDisplayName(parent, t),
                })}
              </button>
            )}
          </div>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {server.authStatus === "notLoggedIn" && (
              <Button
                variant="outline"
                size="lg"
                className="h-8 gap-1.5 text-xs"
                disabled={oauthPending}
                onClick={() => void run(() => cap.login(server.name))}
              >
                {oauthPending ? (
                  <IconLoader2 className="size-3.5 animate-spin" />
                ) : (
                  <IconKey className="size-3.5" />
                )}
                {t("settings.mcp.login")}
              </Button>
            )}
            {!server.pack && (
              <Button
                variant="outline"
                size="lg"
                className="h-8 gap-1.5 text-xs"
                aria-label={t("common.edit")}
                onClick={() =>
                  cap.navigate({
                    tab: "mcp",
                    id: server.name,
                    editor: "edit",
                  })
                }
              >
                <IconPencil className="size-3.5" />
                {t("capabilityCenter.mcp.editAction")}
              </Button>
            )}
            <EnabledSwitch
              className="ml-1"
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
                busy={removing}
                onClick={() => setRemove(true)}
              />
            )}
          </div>
        }
      />

      {failed && (
        <div
          className={cn(
            "mt-6 rounded-surface border p-4",
            status.needsLogin
              ? "border-warning/30 bg-warning/10 text-warning"
              : "border-destructive/30 bg-destructive/10 text-destructive",
          )}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <IconAlertTriangle className="mt-0.5 size-5 shrink-0" />
              <div className="space-y-1">
                <h3 className="text-sm font-semibold">
                  {t(
                    status.needsLogin
                      ? "capabilityCenter.mcp.needsLogin"
                      : "capabilityCenter.mcp.startupFailed",
                  )}
                </h3>
                <p className="text-xs opacity-90">
                  {t(
                    status.needsLogin
                      ? "capabilityCenter.mcp.needsLoginDesc"
                      : "capabilityCenter.mcp.startupFailedDesc",
                  )}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {status.needsLogin ? (
                <Button
                  variant="primary"
                  size="lg"
                  className="h-8 gap-1.5 text-xs"
                  disabled={oauthPending}
                  onClick={() => void run(() => cap.login(server.name))}
                >
                  {oauthPending ? (
                    <IconLoader2 className="size-3.5 animate-spin" />
                  ) : (
                    <IconKey className="size-3.5" />
                  )}
                  {t("settings.mcp.login")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="lg"
                  className="h-8 border-destructive/30 bg-background/80 text-xs text-foreground hover:bg-background"
                  disabled={retrying}
                  onClick={() => void run(() => cap.reloadMcp())}
                >
                  {retrying ? (
                    <IconLoader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <IconRefresh className="mr-1.5 size-3.5" />
                  )}
                  {t(
                    retrying
                      ? "capabilityCenter.mcp.retrying"
                      : "capabilityCenter.mcp.retry",
                  )}
                </Button>
              )}
            </div>
          </div>
          {server.error && (
            <div className="mt-3">
              <div className="flex items-center justify-between border-t border-current/15 pt-2 text-xs">
                <button
                  type="button"
                  className="soft-ring flex cursor-pointer items-center gap-1 rounded font-medium hover:underline focus-visible:soft-ring-active"
                  aria-expanded={details}
                  onClick={() => setDetails(!details)}
                >
                  <IconChevronDown
                    className={cn("size-3.5", details && "rotate-180")}
                  />
                  {t("capabilityCenter.mcp.errorDetails")}
                </button>
                <button
                  type="button"
                  className="soft-ring flex cursor-pointer items-center gap-1 rounded text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
                  onClick={() => void copyError()}
                >
                  {copied ? (
                    <IconCheck className="size-3.5 text-success" />
                  ) : (
                    <IconCopy className="size-3.5" />
                  )}
                  <span>
                    {t(
                      copied
                        ? "capabilityCenter.mcp.copied"
                        : "capabilityCenter.mcp.copyError",
                    )}
                  </span>
                </button>
              </div>
              {details && (
                <div className="mt-2 max-h-64 overflow-y-auto rounded-lg bg-background/90 p-3 font-mono text-xs text-foreground shadow-inner">
                  <pre className="whitespace-pre-wrap break-all leading-relaxed">
                    {server.error}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 内容区标签页（遵循 UI 风格规范「内容区标签页」：底边线 + 2px primary 底条） */}
      <div
        role="tablist"
        aria-label={title}
        className="mt-7 flex items-center gap-1 border-b border-border"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`mcp-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`mcp-panel-${tab.id}`}
              className={cn(
                "soft-ring relative inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md rounded-b-none px-3 text-xs font-medium focus-visible:soft-ring-active",
                selected
                  ? "text-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:bg-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span className="tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* 工具面板 */}
      {activeTab === "tools" && (
        <section
          role="tabpanel"
          id="mcp-panel-tools"
          aria-labelledby="mcp-tab-tools"
          className="mt-5"
        >
          {server.tools.length > 0 ? (
            <>
              <div className="relative mb-3 max-w-sm">
                <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8.5 rounded-lg border-border/60 bg-muted/40 pl-8.5 text-xs focus:bg-background"
                  value={toolQuery}
                  aria-label={t("capabilityCenter.mcp.searchTools", {
                    count: server.tools.length,
                  })}
                  placeholder={t("capabilityCenter.mcp.searchTools", {
                    count: server.tools.length,
                  })}
                  onChange={(event) => setToolQuery(event.target.value)}
                />
              </div>
              {filteredTools.length ? (
                <div className="divide-y divide-border/60 overflow-hidden rounded-surface border border-border/70 bg-card">
                  {filteredTools.map((tool) => {
                    const approval = approvalBadgeMeta(tool.approvalMode, t);
                    return (
                      <div
                        key={tool.name}
                        className="flex items-start justify-between gap-4 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="text-sm font-medium text-foreground">
                              {tool.title || tool.name}
                            </span>
                            <span className="truncate font-mono text-2xs text-muted-foreground">
                              {tool.publicName || tool.name}
                            </span>
                          </div>
                          {tool.description && (
                            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                              {tool.description}
                            </p>
                          )}
                        </div>
                        <StatusBadge tone={approval.tone} className="mt-0.5">
                          {approval.label}
                        </StatusBadge>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-surface border border-dashed border-border/60 py-10 text-center text-xs text-muted-foreground">
                  {t("capabilityCenter.mcp.noToolMatches")}
                </div>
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
        </section>
      )}

      {/* 资源面板 */}
      {activeTab === "resources" && (
        <section
          role="tabpanel"
          id="mcp-panel-resources"
          aria-labelledby="mcp-tab-resources"
          className="mt-5"
        >
          {items.length || templates.length ? (
            <div className="divide-y divide-border/60 overflow-hidden rounded-surface border border-border/70 bg-card">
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
                    <div className="truncate text-sm font-medium">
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
        </section>
      )}

      {/* 连接与配置面板 */}
      {activeTab === "config" && (
        <section
          role="tabpanel"
          id="mcp-panel-config"
          aria-labelledby="mcp-tab-config"
          className="mt-5"
        >
          <dl className="grid gap-x-6 gap-y-3 rounded-surface border border-border/70 bg-card p-5 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
            <dt className="text-muted-foreground">
              {t("capabilityCenter.mcp.transport")}
            </dt>
            <dd>
              {t(
                server.config.url !== undefined
                  ? "capabilityCenter.mcp.transportHttp"
                  : "capabilityCenter.mcp.transportStdio",
              )}
            </dd>
            <dt className="text-muted-foreground">
              {t("capabilityCenter.mcp.endpoint")}
            </dt>
            <dd className="break-all font-mono text-xs">{endpoint || "—"}</dd>
            <dt className="text-muted-foreground">
              {t("capabilityCenter.mcp.version")}
            </dt>
            <dd className="font-mono text-xs">
              {server.serverInfo?.version || "—"}
            </dd>
            <dt className="text-muted-foreground">
              {t("capabilityCenter.mcp.authentication")}
            </dt>
            <dd>{t(authLabelKey(server.authStatus))}</dd>
            <dt className="text-muted-foreground">
              {t("capabilityCenter.mcp.source")}
            </dt>
            <dd>
              {parent ? (
                <button
                  type="button"
                  className="soft-ring cursor-pointer rounded text-link hover:underline focus-visible:soft-ring-active"
                  onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
                >
                  {t("capabilityCenter.mcp.sourcePackReadonly", {
                    name: pluginDisplayName(parent, t),
                  })}
                </button>
              ) : (
                t("capabilityCenter.mcp.sourceCustom")
              )}
            </dd>
          </dl>
        </section>
      )}

      {remove && (
        <Confirmation
          destructive
          appearance="outline"
          title={t("settings.mcp.deleteConfirmTitle")}
          description={t("settings.mcp.deleteConfirmDescription", {
            name: title,
          })}
          action={t("common.delete")}
          onClose={() => setRemove(false)}
          onConfirm={() => {
            setRemove(false);
            setRemoving(true);
            void run(async () => {
              const location = cap.store.getState().location;
              await cap.removeMcp(server.name);
              app.foundation.notices.showNotice(
                "success",
                t("capabilityCenter.mcp.deletedNotice", { name: server.name }),
              );
              if (cap.store.getState().location === location)
                cap.navigate({ tab: "mcp" });
            }).finally(() => setRemoving(false));
          }}
        />
      )}
    </>
  );
}
