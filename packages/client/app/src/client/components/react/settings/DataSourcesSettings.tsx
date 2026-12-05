import { useEffect, useState, useRef } from "react";
import { useStore } from "zustand";
import {
  IconAdjustments,
  IconBuildingStore,
  IconCheck,
  IconCircleArrowUp,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconKey,
  IconLoader2,
  IconRefresh,
  IconShieldCheck,
  IconTrash,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  BEARER_TOKEN_FIELD,
  credentialFieldsOf,
  credentialsOptional,
  storesLocalCredentials,
  resolveDataSourceDisplay,
} from "@/services/data-sources.service";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { InternalUserMark } from "./AccountSettings";
import { Button, IconButton } from "@ftai/design-system";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import { Tooltip, TooltipTrigger, TooltipContent } from "../ui/Tooltip";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../ui/Dialog";

/** 源列表标题后的状态徽标 */
const BADGE =
  "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-2xs font-medium";

export function DataSourcesSettings() {
  const app = useApplication(),
    controller = app.dataSourcesSettings!,
    state = useStore(controller.store),
    data = useStore(app.composer.store),
    personal = app.personalSettings!,
    account = useStore(app.identity, (state) => state.account),
    sso = useStore(personal.store),
    shell = useShell(),
    detail = useStore(shell.store, (state) => state.settingsDetail),
    messages = useCoreMessages(),
    { t } = messages;
  const currentDetail = useRef(detail);
  currentDetail.current = detail;
  const [draft, setDraft] = useState<Record<string, string>>({}),
    [show, setShow] = useState(false),
    // 一键授权失败的说明替换服务地址行的描述，切换详情源或重试时清掉。
    [originError, setOriginError] = useState<string | null>(null);
  const sources = controller.sources(),
    source = sources.find((source) => source.id === detail);
  useEffect(() => {
    void controller.refresh();
  }, [controller]);
  useEffect(() => {
    setDraft({});
    setShow(false);
    setOriginError(null);
    if (source && storesLocalCredentials(source.auth))
      void controller.credentialStatus(source.id);
  }, [
    controller,
    personal,
    source?.id,
    source?.version,
    account?.user?.id,
    account?.user?.activeCompanyId,
  ]);
  const hasSso = data.sources.some(
    (source) => source.auth.type === "enterpriseSso",
  );
  useEffect(() => {
    if (hasSso) void personal.loadAccount();
  }, [personal, hasSso, account?.user?.id, account?.user?.activeCompanyId]);
  useEffect(() => {
    if (
      state.loaded &&
      detail &&
      !data.loading &&
      !data.catalogErrors.sources &&
      !source
    )
      shell.setSettingsDetail(null);
  }, [
    state.loaded,
    detail,
    source,
    data.loading,
    data.catalogErrors.sources,
    shell,
  ]);
  const enabled = source ? controller.enablementOf(source.id) : null,
    update = source && controller.updateFor(source.id),
    fields = source ? credentialFieldsOf(source.auth) : [],
    configured = source ? state.configured[source.id] ?? [] : [];
  const busy = source ? state.busy.has(`source:${source.id}`) : false,
    credentialBusy = source ? state.busy.has(`credential:${source.id}`) : false;
  const display = (
    entry: Parameters<typeof resolveDataSourceDisplay>[0],
    id: string,
  ) => resolveDataSourceDisplay(entry, id, messages.locale());
  const refreshing = data.loading || state.market.loading;
  /**
   * 必填凭证已查询到缺项。凭证状态只在进过详情页后才查询，未查询的源不判定；
   * 可选凭证未配置时按免费额度调用，不算缺失。
   */
  const credentialsMissing = (item: (typeof sources)[number]) => {
    const required = credentialFieldsOf(item.auth),
      known = state.configured[item.id];
    return (
      !credentialsOptional(item.auth) &&
      !!required &&
      !!known &&
      !required.every((field) => known.includes(field))
    );
  };
  const error = state.error && (
    <SettingsGroup variant="plain">
      <p role="alert" className="py-2 text-sm text-destructive">
        {state.error}
      </p>
    </SettingsGroup>
  );
  /** 源的服务 origin 是否已授权；无 origin 或名单未读到时为 null（未知）。 */
  const originAuthorized = (item: (typeof sources)[number]) => {
    const origin =
      item.auth.type === "enterpriseSso" ? item.auth.origin : undefined;
    return origin && sso.origins ? sso.origins.includes(origin) : null;
  };
  if (source) {
    const name = display(source.locales, source.id),
      origin =
        source.auth.type === "enterpriseSso" ? source.auth.origin : undefined,
      authorized = originAuthorized(source),
      canAuthorize = authorized === false && !!account?.internal,
      usesFtshareAccountKey =
        source.id === "ftshare" &&
        source.auth.type === "headers" &&
        source.auth.names.some(
          (header) => header.toUpperCase() === "FTSHARE_API_KEY",
        ),
      ftshareSignedIn = usesFtshareAccountKey && Boolean(account?.user);
    return (
      <SettingsPage
        back
        title={name.name}
        description={name.description}
        onBack={() => shell.setSettingsDetail(null)}
      >
        <SettingsGroup title={t("settings.dataSources.detail.generalTitle")}>
          <SettingsRow
            title={t("settings.dataSources.detail.enableTitle")}
            description={t("settings.dataSources.detail.enableDescription")}
            action={
              <Switch
                checked={enabled!.enabled}
                aria-label={t("settings.dataSources.detail.enableTitle")}
                onCheckedChange={(value) => {
                  void controller.enabled(source.id, value);
                }}
              />
            }
          />
          <SettingsRow
            title={t("settings.dataSources.detail.versionTitle")}
            action={
              <span className="text-sm tabular-nums">{source.version}</span>
            }
          />
          <SettingsRow
            title={t("settings.dataSources.detail.itemsTitle")}
            action={
              <span className="text-sm tabular-nums">
                {t("settings.dataSources.itemCount", {
                  count: source.totalItemCount,
                })}
              </span>
            }
          />
          {update && (
            <SettingsRow
              title={t("settings.dataSources.detail.updateTitle")}
              description={t("settings.dataSources.detail.updateDescription", {
                version: update.targetVersion,
              })}
              action={
                <Button
                  variant="outline"
                  size="lg"
                  className="h-8 shrink-0 gap-2 px-3"
                  disabled={busy}
                  onClick={() => {
                    void controller.install(update);
                  }}
                >
                  {busy ? (
                    <IconLoader2 className="size-4 animate-spin" />
                  ) : (
                    <IconDownload className="size-4" />
                  )}
                  {t("settings.dataSources.market.update")}
                </Button>
              }
            />
          )}
          <SettingsRow
            title={t("settings.dataSources.detail.uninstallTitle")}
            description={t("settings.dataSources.detail.uninstallDescription")}
            action={
              <Button
                variant="destructive"
                size="lg"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={busy}
                onClick={() => {
                  void controller.uninstall(source.id);
                }}
              >
                <IconTrash className="size-4" />
                {t("settings.dataSources.detail.uninstallAction")}
              </Button>
            }
          />
        </SettingsGroup>
        {source.auth.type === "enterpriseSso" ? (
          <SettingsGroup
            title={t("settings.dataSources.credentials.sso.title")}
            description={t("settings.dataSources.credentials.sso.description")}
          >
            <SettingsRow
              title={t("settings.account.enterpriseSso.credentialTitle")}
              description={t(
                sso.sso === null
                  ? "settings.dataSources.credentials.sso.unknown"
                  : sso.sso.connected
                    ? "settings.dataSources.credentials.sso.connected"
                    : "settings.dataSources.credentials.sso.disconnected",
              )}
              action={
                <Button
                  variant="outline"
                  size="lg"
                  className="h-8 shrink-0 gap-2 px-3"
                  onClick={() => shell.openSettings("account")}
                >
                  <IconShieldCheck className="size-4" />
                  {t("settings.dataSources.credentials.sso.openAccount")}
                </Button>
              }
            />
            {origin && (
              <SettingsRow
                title={t("settings.dataSources.credentials.sso.originTitle")}
                description={
                  originError ??
                  t(
                    authorized === true
                      ? "settings.dataSources.credentials.sso.originAuthorized"
                      : authorized === null
                        ? "settings.dataSources.credentials.sso.originUnknown"
                        : account?.internal
                          ? "settings.dataSources.credentials.sso.originMissing"
                          : "settings.dataSources.credentials.sso.originExternal",
                    { origin },
                  )
                }
                action={
                  canAuthorize && (
                    <Button
                      variant="primary"
                      size="lg"
                      className="h-8 shrink-0 gap-2 px-3"
                      disabled={state.busy.has("origin")}
                      onClick={() => {
                        setOriginError(null);
                        const detail = source.id;
                        controller.authorizeOrigin(origin).catch((error) => {
                          if (currentDetail.current === detail)
                            setOriginError(
                              t(
                                "settings.dataSources.credentials.sso.authorizeFailed",
                                {
                                  message:
                                    error instanceof Error
                                      ? error.message
                                      : String(error),
                                },
                              ),
                            );
                        });
                      }}
                    >
                      {state.busy.has("origin") ? (
                        <IconLoader2 className="size-4 animate-spin" />
                      ) : (
                        <IconShieldCheck className="size-4" />
                      )}
                      {t("settings.dataSources.credentials.sso.authorize")}
                    </Button>
                  )
                }
              />
            )}
          </SettingsGroup>
        ) : (
          storesLocalCredentials(source.auth) && (
            <SettingsGroup
              variant="form"
              title={t("settings.dataSources.credentials.title")}
              description={t(
                usesFtshareAccountKey
                  ? "settings.dataSources.credentials.descriptionFtshareAccount"
                  : credentialsOptional(source.auth)
                    ? "settings.dataSources.credentials.descriptionOptional"
                    : "settings.dataSources.credentials.description",
              )}
            >
              {fields === null ? (
                <p className="text-sm text-muted-foreground">
                  {t("settings.dataSources.credentials.unsupported")}
                </p>
              ) : (
                <>
                  {fields.map((field) => (
                    <div key={field} className="grid gap-1.5">
                      <label className="text-sm font-medium leading-none">
                        {field === BEARER_TOKEN_FIELD
                          ? t("settings.dataSources.credentials.tokenLabel")
                          : field}
                      </label>
                      <div className="relative">
                        <Input
                          type={show ? "text" : "password"}
                          autoComplete="off"
                          className="pr-10"
                          aria-label={
                            field === BEARER_TOKEN_FIELD
                              ? t("settings.dataSources.credentials.tokenLabel")
                              : field
                          }
                          placeholder={
                            configured.includes(field)
                              ? t(
                                  "settings.dataSources.credentials.placeholderConfigured",
                                )
                              : ftshareSignedIn &&
                                  field.toUpperCase() === "FTSHARE_API_KEY"
                                ? t(
                                    "settings.dataSources.credentials.placeholderAccountKey",
                                  )
                                : t(
                                    "settings.dataSources.credentials.placeholderEmpty",
                                  )
                          }
                          value={draft[field] ?? ""}
                          onChange={(event) =>
                            setDraft({ ...draft, [field]: event.target.value })
                          }
                        />
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <IconButton
                              variant="ghost"
                              size="sm"
                              className="absolute right-1.5 top-1/2 -translate-y-1/2"
                              label={t(
                                show
                                  ? "settings.dataSources.credentials.hide"
                                  : "settings.dataSources.credentials.show",
                              )}
                              onClick={() => setShow(!show)}
                             icon={show ? (
                                <IconEyeOff className="size-4" />
                              ) : (
                                <IconEye className="size-4" />
                              )} />
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {t(
                              show
                                ? "settings.dataSources.credentials.hide"
                                : "settings.dataSources.credentials.show",
                            )}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  ))}
                  <div className="flex items-center justify-between gap-4">
                    <p className="text-xs text-muted-foreground/70">
                      {t(
                        fields.every((field) => configured.includes(field))
                          ? ftshareSignedIn
                            ? "settings.dataSources.credentials.configuredOverridingAccountKey"
                            : "settings.dataSources.credentials.configured"
                          : ftshareSignedIn
                            ? "settings.dataSources.credentials.usingAccountKey"
                            : credentialsOptional(source.auth)
                              ? "settings.dataSources.credentials.missingOptional"
                              : "settings.dataSources.credentials.missing",
                      )}
                    </p>
                    <div className="flex shrink-0 gap-2">
                      <Button
                        variant="outline"
                        size="lg"
                        className="h-8 shrink-0 gap-2 px-3"
                        disabled={credentialBusy || !configured.length}
                        onClick={() => {
                          void controller
                            .credentials(source.id, null)
                            .then((saved) => {
                              if (saved && currentDetail.current === source.id)
                                setDraft({});
                            });
                        }}
                      >
                        <IconTrash className="size-4" />
                        {t("settings.dataSources.credentials.clear")}
                      </Button>
                      <Button
                        variant="primary"
                        size="lg"
                        className="h-8 shrink-0 gap-2 px-3"
                        disabled={
                          credentialBusy ||
                          !Object.values(draft).some((value) => value.trim())
                        }
                        onClick={() => {
                          const values = Object.fromEntries(
                            Object.entries(draft)
                              .map(([field, value]) => [field, value.trim()])
                              .filter(([, value]) => value),
                          );
                          void controller
                            .credentials(source.id, values)
                            .then((saved) => {
                              if (saved && currentDetail.current === source.id)
                                setDraft({});
                            });
                        }}
                      >
                        {credentialBusy ? (
                          <IconLoader2 className="size-4 animate-spin" />
                        ) : (
                          <IconKey className="size-4" />
                        )}
                        {t("settings.dataSources.credentials.save")}
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </SettingsGroup>
          )
        )}
        {error}
        {!!source.categories.length && (
          <SettingsGroup
            title={t("settings.dataSources.detail.categoriesTitle")}
            description={
              t("settings.dataSources.detail.categoriesDescription") +
              (source.topLevelItemCount > 0
                ? t("settings.dataSources.detail.topLevelHint", {
                    count: source.topLevelItemCount,
                  })
                : "")
            }
          >
            {source.categories.map((category) => (
              <SettingsRow
                key={category.id}
                title={category.title}
                description={[
                  category.description,
                  t("settings.dataSources.itemCount", {
                    count: category.itemCount,
                  }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                action={
                  <Switch
                    checked={
                      !enabled!.disabledCategoryIds.includes(category.id)
                    }
                    disabled={!enabled!.enabled}
                    aria-label={category.title}
                    onCheckedChange={(value) => {
                      void controller.enabled(source.id, value, category.id);
                    }}
                  />
                }
              />
            ))}
          </SettingsGroup>
        )}
      </SettingsPage>
    );
  }
  return (
    <SettingsPage
      title={t("settings.dataSources.title")}
      description={t("settings.dataSources.description")}
    >
      {error}
      {data.catalogErrors.sources ? (
        <SettingsGroup variant="plain">
          <p className="py-6 text-sm text-muted-foreground">
            {t("settings.dataSources.loadFailed")}
          </p>
        </SettingsGroup>
      ) : !data.loading && !sources.length ? (
        <SettingsGroup variant="plain">
          <p className="py-6 text-sm text-muted-foreground">
            {t("settings.dataSources.empty")}
          </p>
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title={t("settings.dataSources.listTitle")}
          description={t("settings.dataSources.listDescription")}
        >
          {sources.map((source) => {
            const name = display(source.locales, source.id);
            return (
              <SettingsRow
                key={source.id}
                title={name.name}
                description={name.description}
                titleSuffix={
                  <>
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      v{source.version}
                    </span>
                    {/* 只有内部用户看得到内部源，标记是提醒「外部用户不可见」 */}
                    {source.visibility === "internal" && <InternalUserMark />}
                    {!source.supported ? (
                      <span className={`${BADGE} bg-warning/10 text-warning`}>
                        {t("settings.dataSources.badges.unsupported")}
                      </span>
                    ) : (
                      !controller.enablementOf(source.id).enabled && (
                        <span className={`${BADGE} bg-accent/60 text-muted-foreground`}>
                          {t("settings.dataSources.badges.disabled")}
                        </span>
                      )
                    )}
                    {controller.updateFor(source.id) && (
                      <span className={`${BADGE} bg-primary/10 text-link`}>
                        {t("settings.dataSources.badges.updateAvailable")}
                      </span>
                    )}
                    {credentialsMissing(source) && (
                      <span className={`${BADGE} bg-warning/10 text-warning`}>
                        {t("settings.dataSources.badges.credentialsMissing")}
                      </span>
                    )}
                    {/* 未登录时只显示「未登录 SSO」，不叠「服务地址未授权」；状态未知时都不显示 */}
                    {source.auth.type === "enterpriseSso" &&
                      (sso.sso?.connected === false ? (
                        <span className={`${BADGE} bg-warning/10 text-warning`}>
                          {t("settings.dataSources.badges.ssoMissing")}
                        </span>
                      ) : (
                        originAuthorized(source) === false && (
                          <span className={`${BADGE} bg-warning/10 text-warning`}>
                            {t("settings.dataSources.badges.ssoOriginMissing")}
                          </span>
                        )
                      ))}
                  </>
                }
                action={
                  <Button
                    variant="outline"
                    size="lg"
                    className="h-8 shrink-0 gap-2 px-3"
                    disabled={!source.supported}
                    onClick={() => shell.setSettingsDetail(source.id)}
                  >
                    <IconAdjustments className="size-4" />
                    {t("settings.dataSources.manage")}
                  </Button>
                }
              />
            );
          })}
        </SettingsGroup>
      )}
      <SettingsGroup variant="plain">
        <div className="settings-list-actions">
          <Button
            variant="primary"
            size="lg"
            className="h-8 shrink-0 gap-2 px-3"
            onClick={() => controller.market(true)}
          >
            <IconBuildingStore className="size-4" />
            {t("settings.dataSources.market.browse")}
          </Button>
          <Button
            variant="outline"
            size="lg"
            className="h-8 shrink-0 gap-2 px-3"
            disabled={refreshing}
            onClick={() => {
              void controller.refresh(true);
            }}
          >
            {refreshing ? (
              <IconLoader2 className="size-4 animate-spin" />
            ) : (
              <IconRefresh className="size-4" />
            )}
            {t("settings.dataSources.refresh")}
          </Button>
        </div>
      </SettingsGroup>
      <DataSourceMarket />
    </SettingsPage>
  );
}

function DataSourceMarket() {
  const app = useApplication(),
    controller = app.dataSourcesSettings!,
    state = useStore(controller.store),
    sso = useStore(app.personalSettings!.store),
    messages = useCoreMessages(),
    { t } = messages;
  const { entries, loading, failed } = state.market;
  return (
    <Dialog
      open={state.marketOpen}
      onOpenChange={(value) => controller.market(value)}
    >
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("settings.dataSources.market.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.dataSources.market.description")}
          </DialogDescription>
        </DialogHeader>
        {/* 刷新时已有条目继续显示，只有还没有条目时才显示加载 */}
        {loading && !entries.length ? (
          <div
            role="status"
            aria-label={t("settings.dataSources.market.loading")}
            className="flex items-center justify-center py-6 text-muted-foreground"
          >
            <IconLoader2 className="size-5 animate-spin" />
          </div>
        ) : failed && !entries.length ? (
          <div className="flex flex-col items-center gap-3 py-5">
            <p className="text-sm text-muted-foreground">
              {t("settings.dataSources.market.loadFailed")}
            </p>
            <Button
              variant="outline"
              size="lg"
              className="h-8 gap-2 px-3"
              onClick={() => {
                void controller.loadMarket(true);
              }}
            >
              <IconRefresh className="size-4" />
              {t("settings.dataSources.market.retry")}
            </Button>
          </div>
        ) : !entries.length ? (
          <p className="py-5 text-center text-sm text-muted-foreground">
            {t("settings.dataSources.market.empty")}
          </p>
        ) : (
          // 两侧 4px 留白让行内按钮的聚焦环不被滚动区裁掉。
          <div className="-mx-1 max-h-[60vh] overflow-y-auto px-1">
            <div
              role="list"
              className="divide-y divide-border/60 rounded-surface-inner border border-border/70 bg-card"
            >
              {entries.map((entry) => {
                // 展示要装的版本；没有能装的版本时展示最新的（它的 minAppVersion 就是「需升级」的原因）
                const shown =
                    entry.versions.find(
                      (version) => version.version === entry.targetVersion,
                    ) ?? entry.versions[0],
                  name = resolveDataSourceDisplay(
                    shown.locales,
                    entry.id,
                    messages.locale(),
                  ),
                  busy = state.busy.has(`source:${entry.id}`),
                  // 安装即授权：只有可安装的行才提示将授权的地址，已在名单里的地址不再提示。
                  origin =
                    entry.status === "notInstalled" &&
                    shown.ssoOrigin &&
                    !sso.origins?.includes(shown.ssoOrigin)
                      ? shown.ssoOrigin
                      : null,
                  description = [
                    name.description,
                    shown.itemCount === undefined
                      ? ""
                      : t("settings.dataSources.itemCount", {
                          count: shown.itemCount,
                        }),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                return (
                  <div
                    key={entry.id}
                    role="listitem"
                    className="flex items-center gap-3 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 truncate text-sm font-medium">
                          {name.name}
                        </span>
                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                          v{shown.version}
                        </span>
                        {shown.visibility === "internal" && <InternalUserMark />}
                      </div>
                      {description && (
                        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                          {description}
                        </p>
                      )}
                      {origin && (
                        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                          {t("settings.dataSources.market.ssoOriginHint", {
                            origin,
                          })}
                        </p>
                      )}
                    </div>
                    {/* 客户端装不上 / 已安装且无更新：只读状态文本，与按钮同高保持行高一致 */}
                    {entry.status === "incompatible" ? (
                      <span
                        title={
                          shown.minAppVersion
                            ? t("settings.dataSources.market.requiresVersion", {
                                version: shown.minAppVersion,
                                current: __APP_VERSION__,
                              })
                            : undefined
                        }
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 px-3 text-xs text-muted-foreground"
                      >
                        <IconCircleArrowUp className="size-3.5" />
                        {t("settings.dataSources.market.requiresUpdate")}
                      </span>
                    ) : entry.status === "installed" ? (
                      <span className="inline-flex h-8 shrink-0 items-center gap-1.5 px-3 text-xs text-muted-foreground">
                        <IconCheck className="size-3.5" />
                        {t("settings.dataSources.market.installed")}
                      </span>
                    ) : (
                      <Button
                        variant={
                          entry.status === "updateAvailable" ? "outline" : "primary"
                        }
                        size="lg"
                        className="h-8 shrink-0 gap-2 px-3"
                        disabled={busy}
                        onClick={() => {
                          void controller.install(entry, origin ? [origin] : []);
                        }}
                      >
                        {busy ? (
                          <IconLoader2 className="size-4 animate-spin" />
                        ) : (
                          <IconDownload className="size-4" />
                        )}
                        {t(
                          entry.status === "updateAvailable"
                            ? "settings.dataSources.market.update"
                            : origin
                              ? "settings.dataSources.market.installAndAuthorize"
                              : "settings.dataSources.market.install",
                        )}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {state.error && (
          <p role="alert" className="text-sm text-destructive">
            {state.error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
