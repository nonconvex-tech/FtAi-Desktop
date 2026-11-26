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
  IconAppWindow,
  IconBox,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconFolder,
  IconKey,
  IconLoader2,
  IconPackage,
  IconPencil,
  IconPlug,
  IconRefresh,
  IconServer,
  IconSparkles,
  IconTool,
  IconTrash,
  IconWebhook,
  type TablerIcon,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { PackEntry, PackHook } from "@/services/plugin.service";
import type { SkillEntry } from "@/services/skill.service";
import type { McpServerEntry } from "@/services/mcp.service";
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
  displayUrl,
  serverTitle,
} from "../../app/mcp/mcp-presentation";
import { Button } from "../ui/Button";
import { PageHeading } from "../ui/PageHeading";
import { Switch } from "../ui/Switch";
import { Markdown } from "../chat/Markdown";
import {
  Confirmation,
  Glyph,
  STICKY_HEADING,
  SectionTitle,
  TooltipButton,
  packErrorText,
  packSourceLabel,
  useCapabilities,
  useCapabilityAction,
} from "./common";

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 能力包 MCP 的摘要：被覆盖或出错时给原因，否则是传输方式、地址或命令与是否需要 OAuth。 */
function serverSummary(server: McpServerEntry, t: Translate) {
  if (server.shadowed) return t("settings.pluginSettings.detail.mcpShadowed");
  if (server.error) return server.error;
  const { config } = server,
    parts = config.url === undefined ? ["STDIO"] : ["HTTP", config.url];
  if (config.command !== undefined)
    parts.push(t("chat.pluginErrors.command", { value: config.command }));
  if (config.oauth_resource !== undefined)
    parts.push(t("chat.pluginErrors.oauthRequired"));
  return parts.join(" · ");
}
function hookSummary(hook: PackHook, t: Translate) {
  return [
    hook.matchers.length
      ? t("chat.pluginErrors.matchers", { value: hook.matchers.join(", ") })
      : "",
    hook.types.length
      ? t("chat.pluginErrors.handlers", { value: hook.types.join(", ") })
      : "",
    hook.commands.length
      ? t("chat.pluginErrors.commands", { value: hook.commands.join(", ") })
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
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
      {PlaceholderIcon && <PlaceholderIcon className="size-5" />}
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

export function PackDetail({ pack }: { pack: PackEntry }) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    data = useStore(app.composer.store),
    run = useCapabilityAction(),
    [remove, setRemove] = useState(false),
    [removing, setRemoving] = useState(false);
  const skills = state.skills.filter((skill) => skill.pack === pack.id),
    servers = data.servers.filter((server) => server.pack === pack.id),
    name = pluginDisplayName(pack, t),
    description = pluginDisplayDescription(
      { ...pack, description: pack.description ?? "" },
      t,
    ),
    tags = pluginDisplayTags(pack),
    problem = packErrorText(pack, t),
    packBusy = state.busy.has(`pack:${pack.id}`);
  const capabilities: {
    id: string;
    label: string;
    icon: TablerIcon;
    description: string;
    rows: {
      key: string;
      name: string;
      summary: string;
      server?: McpServerEntry;
    }[];
  }[] = [
    {
      id: "mcp",
      label: "MCP",
      icon: IconServer,
      description: t("settings.pluginSettings.detail.mcpDescription"),
      rows: servers.map((server) => ({
        key: server.name,
        name: server.name,
        summary: serverSummary(server, t),
        server,
      })),
    },
    {
      id: "apps",
      label: "Apps",
      icon: IconAppWindow,
      description: t("settings.pluginSettings.detail.appDescription"),
      rows: pack.apps.map((item, i) => ({
        key: `${item.name}:${i}`,
        name: item.name,
        summary:
          item.id === undefined
            ? t("chat.pluginErrors.noConnectorId")
            : `Connector ID：${item.id}`,
      })),
    },
    {
      id: "hooks",
      label: "Hooks",
      icon: IconWebhook,
      description: t("settings.pluginSettings.detail.hookDescription"),
      rows: pack.hooks.map((hook, i) => ({
        key: `${hook.event}:${i}`,
        name: hook.event,
        summary: hookSummary(hook, t),
      })),
    },
  ];
  const information = [
    {
      id: "developer",
      label: t("settings.pluginSettings.detail.developer"),
      value:
        pack.developerName || t("settings.pluginSettings.detail.unavailable"),
    },
    {
      id: "source",
      label: t("settings.pluginSettings.detail.source"),
      value: packSourceLabel(pack, t),
    },
    {
      id: "version",
      label: t("settings.pluginSettings.detail.version"),
      value: pack.version,
    },
    {
      id: "pluginId",
      label: t("settings.pluginSettings.detail.pluginId"),
      value: pack.id,
    },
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
      value: pack.path || t("settings.pluginSettings.detail.unavailable"),
    },
  ];
  return (
    <>
      <PageHeading
        className={STICKY_HEADING}
        title={name}
        description={
          description || t("settings.pluginSettings.detail.noDescription")
        }
        leading={<Glyph plugin={pack} className="size-12" />}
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
          <div className="flex max-w-full flex-wrap items-center gap-3">
            <EnabledSwitch
              label={t(
                pack.enabled
                  ? "settings.pluginSettings.detail.enabled"
                  : "settings.pluginSettings.detail.disabled",
              )}
              checked={pack.enabled}
              disabled={!!problem || packBusy}
              aria-label={t(
                pack.enabled ? "settings.disableItem" : "settings.enableItem",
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
          </div>
        }
      />
      {problem && (
        <div className="mt-5 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{problem}</span>
        </div>
      )}
      <section
        className="mt-8 flex flex-wrap items-center gap-x-7 gap-y-3"
        aria-label={t("settings.pluginSettings.detail.overview")}
      >
        <div className="inline-flex min-w-24 items-center gap-2 text-sm">
          <IconSparkles className="size-4 text-muted-foreground" />
          <span>{t("settings.pluginSettings.detail.skills")}</span>
          <span className="tabular-nums text-muted-foreground">
            {skills.length}
          </span>
        </div>
        {capabilities.map((group) => (
          <div
            key={group.id}
            className="inline-flex min-w-24 items-center gap-2 text-sm"
          >
            <group.icon className="size-4 text-muted-foreground" />
            <span>{group.label}</span>
            <span className="tabular-nums text-muted-foreground">
              {group.rows.length}
            </span>
          </div>
        ))}
      </section>
      <section className="mt-9">
        <SectionTitle
          title={t("settings.pluginSettings.detail.skills")}
          count={skills.length}
        />
        {skills.length ? (
          <div className="flex flex-col">
            {skills.map((skill) => {
              const open = () =>
                cap.navigate({ tab: "skills", id: skill.id, pack: pack.id });
              return (
                <div
                  key={skill.id}
                  {...linkProps(
                    t("settings.skills.viewDetails", { name: skill.name }),
                    open,
                  )}
                  className="soft-ring flex min-h-[68px] cursor-pointer items-center gap-3 border-b border-border/50 py-3 hover:bg-accent/20 focus-visible:soft-ring-active"
                >
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent/60">
                    <IconSparkles className="size-4 text-muted-foreground" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">
                      {skill.name}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">
                      {skill.shortDescription ||
                        skill.description ||
                        t("settings.pluginSettings.detail.skillNoDescription")}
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
          <div className="flex min-h-24 items-center gap-2 border-b border-border/50 text-sm text-destructive">
            <IconAlertCircle className="size-4" />
            {capabilityError(state.error, t)}
          </div>
        ) : (
          <Placeholder icon={IconBox}>
            {t("settings.pluginSettings.detail.noSkills")}
          </Placeholder>
        )}
      </section>
      {capabilities.map((group) => (
        <section key={group.id} className="mt-9">
          <SectionTitle title={group.label} count={group.rows.length} />
          {group.rows.length ? (
            <div className="border-b border-border/50 py-4">
              <div className="flex flex-col gap-3">
                {group.rows.map((row) => {
                  const server = row.server,
                    content = (
                      <>
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent/60">
                          <group.icon className="size-4 text-muted-foreground" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">
                            {row.name}
                          </div>
                          <div className="mt-0.5 text-xs leading-5 text-muted-foreground">
                            {row.summary || group.description}
                          </div>
                        </div>
                      </>
                    );
                  if (!server)
                    return (
                      <div
                        key={row.key}
                        className="flex min-h-10 items-center gap-3 rounded-lg"
                      >
                        {content}
                      </div>
                    );
                  const enabled = server.config.enabled !== false;
                  return (
                    <div
                      key={row.key}
                      {...linkProps(
                        t("settings.mcp.viewDetails", { name: row.name }),
                        () =>
                          cap.navigate({
                            tab: "mcp",
                            id: server.name,
                            pack: pack.id,
                          }),
                      )}
                      className="soft-ring flex min-h-10 cursor-pointer items-center gap-3 rounded-lg hover:bg-accent/20 focus-visible:soft-ring-active"
                    >
                      {content}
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
                            { name: row.name },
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
                              () =>
                                cap.setMcpEnabled(server.name, value, pack.id),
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
            </div>
          ) : (
            <Placeholder icon={group.icon} height="min-h-20">
              {t("settings.pluginSettings.detail.noCapability", {
                name: group.label,
              })}
            </Placeholder>
          )}
        </section>
      ))}
      <section className="mt-9">
        <SectionTitle title={t("settings.pluginSettings.detail.information")} />
        <dl className="grid gap-x-6 gap-y-3 py-5 text-sm sm:grid-cols-[7rem_minmax(0,1fr)]">
          {information.map((row) => (
            <div className="contents" key={row.id}>
              <dt className="flex items-center gap-2 text-muted-foreground">
                {row.id === "source" && <IconPackage className="size-3.5" />}
                {row.id === "installLocation" && (
                  <IconFolder className="size-3.5" />
                )}
                <span>{row.label}</span>
              </dt>
              <dd className="min-w-0 break-all text-foreground/85">
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      {remove && (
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
function skillScopeLabel(scope: string | undefined, t: Translate) {
  if (scope === "user") return t("capabilityCenter.skills.scopeUser");
  if (scope === "repo") return t("capabilityCenter.skills.scopeRepo");
  if (scope === "system") return t("capabilityCenter.skills.scopeSystem");
  if (scope === "plugin") return t("capabilityCenter.skills.scopePlugin");
  return t("capabilityCenter.skills.scopeUnknown");
}
const INFO_CARD =
  "mt-8 grid gap-3 rounded-xl border border-border/60 p-4 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]";
const DETAIL_ICON =
  "flex size-16 shrink-0 items-center justify-center rounded-2xl bg-accent/70";
export function SkillDetail({ skill }: { skill: SkillEntry }) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(cap.store),
    packs = useStore(app.composer.store, (s) => s.packs),
    run = useCapabilityAction(),
    [remove, setRemove] = useState(false),
    [removing, setRemoving] = useState(false);
  const reader = useMemo(() => cap.document(skill.path, skill.content), [cap, skill.path, skill.content]),
    text = useStore(reader.store),
    parent = packs.find((pack) => pack.id === skill.pack),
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
  return (
    <>
      <PageHeading
        className={STICKY_HEADING}
        title={name}
        description={description || t("capabilityCenter.skills.noDescription")}
        leading={
          <div className={DETAIL_ICON}>
            <IconSparkles className="size-7 text-muted-foreground" />
          </div>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-3">
            <EnabledSwitch
              label={t(
                skill.enabled
                  ? "capabilityCenter.enabled"
                  : "capabilityCenter.disabled",
              )}
              checked={skill.enabled}
              disabled={
                (!!parent && !parent.enabled) ||
                state.busy.has(`skill:${skill.id}`)
              }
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
      <section className={INFO_CARD}>
        <div className="text-muted-foreground">
          {t("capabilityCenter.skills.scope")}
        </div>
        <div>{skillScopeLabel(skill.scope, t)}</div>
        {skill.shadowedBy && (
          <p className="break-all text-warning sm:col-span-2">
            {t("capabilityCenter.skills.shadowedBy", {
              path: skill.shadowedBy,
            })}
          </p>
        )}
        <div className="text-muted-foreground">
          {t("capabilityCenter.skills.source")}
        </div>
        <div>
          {source}
          {origin?.source && ` · ${origin.source}`}
        </div>
        <div className="flex items-center gap-2 text-muted-foreground">
          <IconFolder className="size-3.5" />
          {t("capabilityCenter.skills.location")}
        </div>
        <div className="min-w-0 break-all">{skill.path}</div>
      </section>
      <section className="mt-8">
        <SectionTitle title={t("capabilityCenter.skills.instructions")} />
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
          <div className="mt-4 rounded-xl border border-border/60 bg-card/50 p-4">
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
    [copied, setCopied] = useState(false);
  const parent = packs.find((pack) => pack.id === server.pack),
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
    endpoint =
      server.config.url !== undefined
        ? displayUrl(server.config.url)
        : server.config.command ?? "",
    // 能力包自带的服务器没有描述时，用能力包里的摘要兜底。
    description =
      server.serverInfo?.description ||
      (server.pack ? serverSummary(server, t) : "") ||
      t("capabilityCenter.mcp.noDescription");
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
  return (
    <>
      <PageHeading
        className={STICKY_HEADING}
        title={title}
        description={description}
        leading={
          <div className={DETAIL_ICON}>
            <IconServer className="size-7 text-muted-foreground" />
          </div>
        }
        titleSuffix={
          failed && (
            <span className="rounded-full bg-destructive/15 px-2.5 py-0.5 text-xs font-medium text-destructive">
              {t("capabilityCenter.mcp.startupFailed")}
            </span>
          )
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <EnabledSwitch
              className="mr-1"
              label={t(
                enabled
                  ? "capabilityCenter.enabled"
                  : "capabilityCenter.disabled",
              )}
              checked={enabled}
              disabled={(!!parent && !parent.enabled) || busy}
              aria-label={t(
                enabled ? "settings.disableItem" : "settings.enableItem",
                { name: title },
              )}
              title={
                parent && !parent.enabled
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
            {server.authStatus === "notLoggedIn" && (
              <Button
                variant="outline"
                size="sm"
                className="gap-2"
                disabled={oauthPending}
                onClick={() => void run(() => cap.login(server.name))}
              >
                {oauthPending ? (
                  <IconLoader2 className="size-4 animate-spin" />
                ) : (
                  <IconKey className="size-4" />
                )}
                {t("settings.mcp.login")}
              </Button>
            )}
            {!server.pack && (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("common.edit")}
                  onClick={() =>
                    cap.navigate({
                      tab: "mcp",
                      id: server.name,
                      editor: "edit",
                    })
                  }
                >
                  <IconPencil className="size-4" />
                </Button>
                <RemoveButton
                  label={t("common.delete")}
                  busy={removing}
                  onClick={() => setRemove(true)}
                />
              </>
            )}
          </div>
        }
      />
      {failed && (
        <div className="mt-6 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-destructive dark:bg-destructive/15">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <IconAlertTriangle className="mt-0.5 size-5 shrink-0 text-destructive" />
              <div className="space-y-1">
                <h3 className="text-sm font-semibold">
                  {t("capabilityCenter.mcp.startupFailed")}
                </h3>
                <p className="text-xs opacity-90">
                  {t("capabilityCenter.mcp.startupFailedDesc")}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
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
            </div>
          </div>
          {server.error && (
            <div className="mt-3">
              <div className="flex items-center justify-between border-t border-destructive/20 pt-2 text-xs">
                <button
                  type="button"
                  className="flex items-center gap-1 font-medium text-destructive hover:underline focus-visible:outline-none"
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
                  className="flex items-center gap-1 text-muted-foreground hover:text-foreground focus-visible:outline-none"
                  onClick={() => void copyError()}
                >
                  {copied ? (
                    <IconCheck className="size-3.5 text-emerald-500" />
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
      <section className={INFO_CARD}>
        <div className="text-muted-foreground">
          {t("capabilityCenter.mcp.transport")}
        </div>
        <div>
          {t(
            server.config.url !== undefined
              ? "capabilityCenter.mcp.transportHttp"
              : "capabilityCenter.mcp.transportStdio",
          )}
        </div>
        <div className="text-muted-foreground">
          {t("capabilityCenter.mcp.endpoint")}
        </div>
        <div className="break-all">{endpoint || "—"}</div>
        <div className="text-muted-foreground">
          {t("capabilityCenter.mcp.version")}
        </div>
        <div>{server.serverInfo?.version || "—"}</div>
        <div className="text-muted-foreground">
          {t("capabilityCenter.mcp.authentication")}
        </div>
        <div>{t(authLabelKey(server.authStatus))}</div>
        {parent && (
          <>
            <div className="text-muted-foreground">
              {t("capabilityCenter.mcp.source")}
            </div>
            <div>
              {t("capabilityCenter.sourcePlugin", {
                name: pluginDisplayName(parent, t),
              })}
            </div>
          </>
        )}
      </section>
      <section className="mt-9">
        <SectionTitle
          title={t("capabilityCenter.mcp.tools")}
          count={server.tools.length}
        />
        {server.tools.length ? (
          <div className="grid gap-x-8 sm:grid-cols-2">
            {server.tools.map((tool) => (
              <div
                key={tool.name}
                className="flex min-h-[68px] items-start gap-3 border-b border-border/50 py-3"
              >
                <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent/60">
                  <IconTool className="size-4 text-muted-foreground" />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">
                    {tool.title || tool.name}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {tool.description || tool.name}
                  </div>
                </div>
              </div>
            ))}
          </div>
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
      <section className="mt-9">
        <SectionTitle
          title={t("capabilityCenter.mcp.resources")}
          count={items.length + templates.length}
        />
        {items.length || templates.length ? (
          <div className="flex flex-col">
            {[
              ...items.map((item) => ({ name: item.name, address: item.uri })),
              ...templates.map((item) => ({
                name: item.name,
                address: item.uriTemplate,
              })),
            ].map((item) => (
              <div
                key={item.address}
                className="flex min-h-[60px] items-center gap-3 border-b border-border/50 py-3"
              >
                <IconPlug className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">
                    {item.name || item.address}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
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
