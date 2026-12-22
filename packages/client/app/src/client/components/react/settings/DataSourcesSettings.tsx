import { useEffect, useId, useState, useRef } from "react";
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
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { Switch } from "../ui/Switch";
import { Tooltip, TooltipTrigger, TooltipContent } from "../ui/Tooltip";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../ui/Dialog";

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
  const fieldId = useId(),
    currentDetail = useRef(detail);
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
      <Notice tone="danger" title={state.error} />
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
      ftshareSignedIn = usesFtshareAccountKey && Boolean(account?.user),
      toggleLabel = t(
        show
          ? "settings.dataSources.credentials.hide"
          : "settings.dataSources.credentials.show",
      );
    /** 写入（values 为 null 时清除）凭证；成功后若仍停在这个源上就清空草稿。 */
    const saveCredentials = (values: Record<string, string> | null) =>
      void controller.credentials(source.id, values).then((saved) => {
        if (saved && currentDetail.current === source.id) setDraft({});
      });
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
                  disabled={busy}
                  onClick={() => {
                    void controller.install(update);
                  }}
                >
                  {busy ? (
                    <Spinner />
                  ) : (
                    <IconDownload />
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
                disabled={busy}
                onClick={() => {
                  void controller.uninstall(source.id);
                }}
              >
                <IconTrash />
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
                  onClick={() => shell.openSettings("account")}
                >
                  <IconShieldCheck />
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
                        <Spinner />
                      ) : (
                        <IconShieldCheck />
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
                  {fields.map((field) => {
                    const fieldLabel =
                        field === BEARER_TOKEN_FIELD
                          ? t("settings.dataSources.credentials.tokenLabel")
                          : field,
                      inputId = `${fieldId}-${field}`;
                    return (
                    <div key={field} className="grid gap-1.5">
                      <label htmlFor={inputId} className="text-sm font-medium leading-none">
                        {fieldLabel}
                      </label>
                      <div className="relative">
                        <Input
                          id={inputId}
                          type={show ? "text" : "password"}
                          autoComplete="off"
                          className="pr-10"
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
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="absolute right-1.5 top-1/2 -translate-y-1/2"
                              aria-label={toggleLabel}
                              onClick={() => setShow(!show)}
                            >
                              {show ? (
                                <IconEyeOff />
                              ) : (
                                <IconEye />
                              )}
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="top">{toggleLabel}</TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                    );
                  })}
                  <div className="flex items-center justify-between gap-4">
                    <p className="text-xs text-muted-foreground">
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
                        disabled={credentialBusy || !configured.length}
                        onClick={() => saveCredentials(null)}
                      >
                        <IconTrash />
                        {t("settings.dataSources.credentials.clear")}
                      </Button>
                      <Button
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
                          saveCredentials(values);
                        }}
                      >
                        {credentialBusy ? (
                          <Spinner />
                        ) : (
                          <IconKey />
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
          <EmptyState title={t("settings.dataSources.empty")} />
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
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      v{source.version}
                    </span>
                    {/* 只有内部用户看得到内部源，标记是提醒「外部用户不可见」 */}
                    {source.visibility === "internal" && <InternalUserMark />}
                    {!source.supported ? (
                      <Badge tone="warning">{t("settings.dataSources.badges.unsupported")}</Badge>
                    ) : (
                      !controller.enablementOf(source.id).enabled && (
                        <Badge>{t("settings.dataSources.badges.disabled")}</Badge>
                      )
                    )}
                    {controller.updateFor(source.id) && (
                      <Badge tone="info">{t("settings.dataSources.badges.updateAvailable")}</Badge>
                    )}
                    {credentialsMissing(source) && (
                      <Badge tone="warning">{t("settings.dataSources.badges.credentialsMissing")}</Badge>
                    )}
                    {/* 未登录时只显示「未登录 SSO」，不叠「服务地址未授权」；状态未知时都不显示 */}
                    {source.auth.type === "enterpriseSso" &&
                      (sso.sso?.connected === false ? (
                        <Badge tone="warning">{t("settings.dataSources.badges.ssoMissing")}</Badge>
                      ) : (
                        originAuthorized(source) === false && (
                          <Badge tone="warning">{t("settings.dataSources.badges.ssoOriginMissing")}</Badge>
                        )
                      ))}
                  </>
                }
                action={
                  <Button
                    variant="outline"
                    disabled={!source.supported}
                    onClick={() => shell.setSettingsDetail(source.id)}
                  >
                    <IconAdjustments />
                    {t("settings.dataSources.manage")}
                  </Button>
                }
              />
            );
          })}
        </SettingsGroup>
      )}
      <SettingsGroup variant="plain">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => controller.market(true)}
          >
            <IconBuildingStore />
            {t("settings.dataSources.market.browse")}
          </Button>
          <Button
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              void controller.refresh(true);
            }}
          >
            {refreshing ? (
              <Spinner />
            ) : (
              <IconRefresh />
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
      <DialogContent size="lg">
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
            <Spinner size="md" />
          </div>
        ) : failed && !entries.length ? (
          <div className="flex flex-col items-center gap-3 py-5">
            <p className="text-sm text-muted-foreground">
              {t("settings.dataSources.market.loadFailed")}
            </p>
            <Button
              variant="outline"
              onClick={() => {
                void controller.loadMarket(true);
              }}
            >
              <IconRefresh />
              {t("settings.dataSources.market.retry")}
            </Button>
          </div>
        ) : !entries.length ? (
          <EmptyState title={t("settings.dataSources.market.empty")} />
        ) : (
          // 两侧 4px 留白让行内按钮的聚焦环不被滚动区裁掉。
          <div className="-mx-1 max-h-[60vh] overflow-y-auto px-1">
            <SettingsGroup>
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
                  <SettingsRow
                    key={entry.id}
                    title={name.name}
                    description={description}
                    titleSuffix={
                      <>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          v{shown.version}
                        </span>
                        {shown.visibility === "internal" && <InternalUserMark />}
                      </>
                    }
                    action={
                      entry.status === "incompatible" ? (
                        <span
                          title={
                            shown.minAppVersion
                              ? t("settings.dataSources.market.requiresVersion", {
                                  version: shown.minAppVersion,
                                  current: __APP_VERSION__,
                                })
                              : undefined
                          }
                          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
                        >
                          <IconCircleArrowUp className="size-3.5" />
                          {t("settings.dataSources.market.requiresUpdate")}
                        </span>
                      ) : entry.status === "installed" ? (
                        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                          <IconCheck className="size-3.5" />
                          {t("settings.dataSources.market.installed")}
                        </span>
                      ) : (
                        <Button
                          variant={
                            entry.status === "updateAvailable" ? "outline" : "default"
                          }
                          disabled={busy}
                          onClick={() => {
                            void controller.install(entry, origin ? [origin] : []);
                          }}
                        >
                          {busy ? <Spinner /> : <IconDownload />}
                          {t(
                            entry.status === "updateAvailable"
                              ? "settings.dataSources.market.update"
                              : origin
                                ? "settings.dataSources.market.installAndAuthorize"
                                : "settings.dataSources.market.install",
                          )}
                        </Button>
                      )
                    }
                  >
                    {origin && (
                      <p className="text-xs text-muted-foreground">
                        {t("settings.dataSources.market.ssoOriginHint", { origin })}
                      </p>
                    )}
                  </SettingsRow>
                );
              })}
            </SettingsGroup>
          </div>
        )}
        {state.error && <Notice tone="danger" title={state.error} />}
      </DialogContent>
    </Dialog>
  );
}
