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
  IconRosetteDiscountCheckFilled,
  IconSearch,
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
import { cn } from "@/lib/utils";
import {
  authLabelKey,
  configSummary,
  displayUrl,
  serverTitle,
  stateLabelKey,
} from "../../app/mcp/mcp-presentation";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import { Markdown } from "../chat/Markdown";
import {
  CapabilityDetailHeader,
  Confirmation,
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
      size="icon-sm"
      className="group"
      disabled={busy}
      onClick={onClick}
    >
      {busy ? (
        <IconLoader2 className="size-4 animate-spin" />
      ) : (
        <IconTrash className="size-4 text-muted-foreground group-hover:text-destructive" />
      )}
    </TooltipButton>
  );
}
/** 详情页里的空态与失败态：统一柔和虚线容器，与列表页空态同源。 */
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
        "cap-empty-box mt-3 flex items-center gap-3 px-4.5 py-4 text-xs",
        height,
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {PlaceholderIcon && <PlaceholderIcon className="size-4.5 shrink-0" />}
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
    shell = useShell(),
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
            size="sm"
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
            ) : !pack ||
              pack.namespace === "market" ||
              pack.installedFrom?.sourceType === "market" ? (
              <span className="cap-origin-official">
                <IconRosetteDiscountCheckFilled
                  className="size-3 shrink-0"
                  aria-hidden="true"
                />
                <span>{sourceLabel}</span>
              </span>
            ) : (
              <StatusBadge tone="neutral">{sourceLabel}</StatusBadge>
            )}
            {isWithdrawn && (
              <StatusBadge tone="warning">
                {t("capabilityCenter.packs.withdrawn")}
              </StatusBadge>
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
                <Button size="sm" variant="secondary" disabled>
                  {t("capabilityCenter.packs.updateAppRequired")}
                </Button>
              ) : (
                <Button
                  size="sm"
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
                    <button
                      type="button"
                      className="cap-update-btn soft-ring focus-visible:soft-ring-active disabled:pointer-events-none disabled:opacity-50"
                      disabled={installBusy || isInstallingThis}
                      onClick={() => void install(resolvedMarketEntry, true)}
                    >
                      {isInstallingThis ? (
                        <IconLoader2 className="size-3.5 shrink-0 animate-spin" />
                      ) : (
                        <IconCircleArrowUp
                          className="size-3.5 shrink-0"
                          stroke={1.9}
                        />
                      )}
                      <span>
                        {t("capabilityCenter.packs.updateToVersion", {
                          version: resolvedMarketEntry.targetVersion,
                        })}
                      </span>
                    </button>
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
          className="cap-banner is-destructive mt-5 flex items-start gap-2"
        >
          <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{problem}</span>
        </div>
      )}

      {isIncompatible && (
        <div className="cap-banner is-warning mt-5 flex items-start gap-2">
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
        <div className="cap-banner is-warning mt-5 flex items-start gap-2">
          <IconAlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{t("capabilityCenter.packs.withdrawnBanner")}</span>
        </div>
      )}

      {isManualConflictWithMarket && !problem && (
        <div className="cap-banner mt-5 text-muted-foreground">
          {t("capabilityCenter.packs.manualInstalledBanner")}
        </div>
      )}

      {pack && !pack.enabled && !problem && (
        <div className="cap-banner is-warning mt-5 flex items-center justify-between gap-3">
          <span>{t("capabilityCenter.packs.disabledBanner")}</span>
          <Button
            variant="ghost"
            size="xs"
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
                    className={cn(
                      "cap-row soft-ring focus-visible:soft-ring-active",
                      !pack.enabled && "opacity-65",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="cap-row-title truncate">
                          {skillDisplayName(
                            { ...skill, pluginId: pack.id },
                            t,
                          )}
                        </span>
                        <span className="cap-code-chip">/{skill.name}</span>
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
            <Placeholder icon={IconAlertCircle} tone="destructive" height="min-h-20">
              {capabilityError(state.error, t)}
            </Placeholder>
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
                    className={cn(
                      "cap-row soft-ring focus-visible:soft-ring-active",
                      !pack.enabled && "opacity-65",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn("size-2 shrink-0 rounded-full", status.dotClass)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="cap-row-title truncate">
                          {server.name}
                        </span>
                        {/* 健康就绪行只留绿点与工具数，异常/启动中状态再显式标出徽章，减少视觉噪点。 */}
                        {server.state !== "ready" && (
                          <StatusBadge tone={status.tone}>
                            {status.label}
                          </StatusBadge>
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
                    <span key={serverName} className="cap-code-chip">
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
        <div className="cap-banner mt-6 text-muted-foreground">
          {t("capabilityCenter.packs.unsupportedNotice", {
            items: unsupportedParts.join(" · "),
          })}
        </div>
      )}

      <section className="mt-7">
        <SectionTitle title={t("settings.pluginSettings.detail.information")} />
        <dl className="cap-meta-grid mt-3">
          {information.map((row) => (
            <div className="cap-meta-cell" key={row.id}>
              <dt className="cap-meta-label">
                {row.id === "source" && <IconPackage className="size-3.5" />}
                {row.id === "installLocation" && (
                  <IconFolder className="size-3.5" />
                )}
                <span>{row.label}</span>
              </dt>
              <dd
                className={cn(
                  "cap-meta-value",
                  (row.id === "version" ||
                    row.id === "pluginId" ||
                    row.id === "installSource" ||
                    row.id === "installLocation") &&
                    "font-mono text-xs",
                )}
                title={row.value}
              >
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
    shell = useShell(),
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
            <span className="cap-code-chip">/{skill.name}</span>
            {parent ? (
              <button
                type="button"
                className="cap-inline-link soft-ring inline-flex cursor-pointer items-center rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary hover:underline focus-visible:soft-ring-active"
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
                size="sm"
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
          className="cap-banner is-warning mt-5 flex items-start gap-2"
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
        <div className="cap-banner is-warning mt-5 flex items-center justify-between gap-3">
          <span>{t("capabilityCenter.packs.disabledBanner")}</span>
          <Button
            variant="ghost"
            size="xs"
            className="shrink-0 text-warning hover:bg-warning/15 hover:text-warning"
            onClick={() => cap.navigate({ tab: "packs", id: parent.id })}
          >
            {pluginDisplayName(parent, t)}
          </Button>
        </div>
      )}

      {/* 3 等分纯白元数据条：与设置页额度卡片和 FeatureStats 同源，把黄金首屏留给 SKILL.md 正文。 */}
      <section className="cap-stat-strip mt-5">
        <div className="cap-stat-cell">
          <div className="text-2xs text-muted-foreground">
            {t("capabilityCenter.skills.source")}
          </div>
          <div className="mt-1 truncate text-xs font-medium text-foreground">
            {source}
            {origin?.source && ` · ${origin.source}`}
          </div>
        </div>
        <div className="cap-stat-cell">
          <div className="text-2xs text-muted-foreground">
            {t("capabilityCenter.skills.invocation")}
          </div>
          <div className="mt-1 truncate text-xs font-medium text-foreground">
            {skillInvocationLabel(skill, t)}
          </div>
        </div>
        <div className="cap-stat-cell">
          <div className="text-2xs text-muted-foreground">
            {t("capabilityCenter.skills.location")}
          </div>
          <button
            type="button"
            className="cap-stat-copy soft-ring mt-1 focus-visible:soft-ring-active"
            title={skill.path}
            onClick={() =>
              void copy(skill.path, t("capabilityCenter.skills.pathCopied"))
            }
          >
            <span className="truncate">{skill.path}</span>
            <IconCopy className="size-3 shrink-0 opacity-65" aria-hidden="true" />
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
                size="xs"
                className="gap-1.5 text-xs text-primary hover:text-primary"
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
          <div className="cap-doc-card mt-3">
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
    shell = useShell(),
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
            <span className="cap-code-chip">{transport}</span>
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
                className="cap-inline-link soft-ring inline-flex cursor-pointer items-center rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary hover:underline focus-visible:soft-ring-active"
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
                size="sm"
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
                size="sm"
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
            "cap-banner mt-5",
            status.needsLogin ? "is-warning" : "is-destructive",
          )}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <IconAlertTriangle className="mt-0.5 size-4.5 shrink-0" />
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold">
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
                  size="sm"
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
                  size="sm"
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
                  className="cap-inline-link soft-ring flex cursor-pointer items-center gap-1 rounded font-medium hover:underline focus-visible:soft-ring-active"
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
                  className="cap-inline-link soft-ring flex cursor-pointer items-center gap-1 rounded text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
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
                <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-border/70 bg-background p-3 font-mono text-xs text-foreground">
                  <pre className="whitespace-pre-wrap break-all leading-relaxed">
                    {server.error}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 内容区全胶囊分段切换（与设置页和 MCP 编辑页统一语言，告别底部蓝线 Tab）。 */}
      <div className="mt-5">
        <div
          role="tablist"
          aria-label={title}
          className="cap-segmented"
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
                className="cap-segmented-item soft-ring focus-visible:soft-ring-active"
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined && (
                  <span className="text-2xs tabular-nums opacity-70">
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 工具面板 */}
      {activeTab === "tools" && (
        <section
          role="tabpanel"
          id="mcp-panel-tools"
          aria-labelledby="mcp-tab-tools"
          className="mt-4"
        >
          {server.tools.length > 0 ? (
            <>
              <div className="relative mb-3 max-w-sm">
                <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/70" />
                <Input
                  className="cap-search-input pl-8.5 text-xs"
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
                <div className="settings-card">
                  {filteredTools.map((tool) => {
                    const approval = approvalBadgeMeta(tool.approvalMode, t);
                    return (
                      <div
                        key={tool.name}
                        className="flex items-start justify-between gap-4 px-4.5 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="cap-row-title">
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
                <div className="cap-empty-box py-10 text-center text-xs text-muted-foreground">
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
          className="mt-4"
        >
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
                  className="flex items-center gap-3 px-4.5 py-3"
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
        </section>
      )}

      {/* 连接与配置面板：统一使用 2 列纯白发丝线网格卡，与插件/能力包详情同源。 */}
      {activeTab === "config" && (
        <section
          role="tabpanel"
          id="mcp-panel-config"
          aria-labelledby="mcp-tab-config"
          className="mt-4"
        >
          <dl className="cap-meta-grid">
            <div className="cap-meta-cell">
              <dt className="cap-meta-label">
                {t("capabilityCenter.mcp.transport")}
              </dt>
              <dd className="cap-meta-value">
                {t(
                  server.config.url !== undefined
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
                  <button
                    type="button"
                    className="cap-inline-link soft-ring cursor-pointer rounded text-primary hover:underline focus-visible:soft-ring-active"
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
            </div>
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
