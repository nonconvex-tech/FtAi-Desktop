import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconLoader2, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { useShell } from "@/composables/react/useShell";
import { grantsForUser } from "@/lib/plugin-capabilities";
import { credentialAccessKey, type ReactCredentialAccess } from "@/stores/react/credential-access";
import type { ReactPluginTrust } from "@/stores/react/plugin-trust";
import type { FeatureRow } from "@/stores/react/plugin-management";
import { COMPUTER_USE_PLUGIN_NAME } from "@/stores/react/settings-pages";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { InternalUserMark } from "./AccountSettings";
import { FeatureDetail, localizedText, managedDescription } from "./FeatureDetail";
import { capabilityLabel } from "../capabilities/PluginCapabilities";

/**
 * 「功能与插件」页（docs/features/feature-pages.md）：列出装着的、能开关或能配置的——FtAi 功能与已安装的第三方插件，每行进它的详情页，
 * 开关与插件自己的设置页都在详情页里；内置功能与送达通道常开，不列。第三方插件的浏览、安装、更新、卸载与说明在能力中心的
 * 「插件」Tab（docs/features/ts-plugin-market.md）。最后是对所有插件生效的插件权限与凭据访问。
 */
export function PluginManagement() {
  const app = useApplication(),
    shell = useShell(),
    manager = app.pluginManagement!,
    { t, locale } = useCoreMessages(),
    state = useStore(manager.store);
  const registry = useStore(
      shell.features.registry.store,
      (s) => s.registrations,
    ),
    revision = useStore(shell.features.registry.store, (s) => s.revision),
    account = useStore(app.identity, (s) => s.account),
    detail = useStore(shell.store, (s) => s.settingsDetail),
    availability = useFeatureAvailability();
  const credentialAccess = app.credentialAccess;
  const localized = (text: Readonly<Record<string, string>> | null) =>
    localizedText(text, locale());
  // 缺少当前客户端的功能元数据时不能猜测可关闭性，避免误关通知通道。
  const rows = [
    ...state.features.map((plugin): FeatureRow => ({ kind: "feature", plugin })),
    ...state.plugins.map((plugin): FeatureRow => ({ kind: "plugin", plugin })),
  ]
    .map((row) => {
      const known = registry
        .filter((registration) => registration.owner === row.plugin.name)
        .map((registration) => registration.feature);
      return {
        row,
        known,
        alwaysOn: known.some((feature) => feature.alwaysOn),
        internal:
          known.some(
            (feature) => feature.view?.internal || feature.settings?.internal,
          ) || availability.internalMark(row.plugin.name),
        // 功能自己说当前不列出的（如远程控制只对白名单账号开放）不列；关掉的插件没有定义，照常列出、可以重新打开。
        listed: known.every((feature) => feature.listed?.() ?? true),
      };
    })
    // 远程停用着的行不列（宿主已停掉整行，docs/features/feature-availability.md）
    // 电脑操控的设置页已挪到设置侧栏「集成」组（入口常驻），这里不再给它一行；
    // 第三方插件不受影响。
    .filter(
      ({ row, listed, internal }) =>
        row.plugin.name !== COMPUTER_USE_PLUGIN_NAME &&
        listed &&
        !availability.unavailable(row.plugin.name) &&
        (!internal || account?.internal),
    );
  // 常开的功能（内置功能、更新、公告）在这里没有可操作的内容，不列；没拿到功能元数据的单独放一组。第三方插件整个停用或只有
  // 后端时本来就没有功能元数据，都列在已安装的插件里：开关对它们照样有效。
  const ftaiFeatures = rows.filter(
      ({ row, known, alwaysOn }) =>
        row.kind === "feature" && !alwaysOn && (known.length > 0 || !row.plugin.enabled),
    ),
    unavailableFeatures = rows.filter(
      ({ row, known }) => row.kind === "feature" && row.plugin.enabled && !known.length,
    ),
    installedPlugins = rows.flatMap(({ row, internal }) =>
      row.kind === "plugin" ? [{ plugin: row.plugin, internal }] : [],
    );
  void revision;
  // 契约没有跨窗口列表事件，重进本页与远程可用性变了时重新取快照；注册表仍即时控制功能视图。
  useEffect(() => {
    void manager.refresh();
  }, [manager, availability]);
  // 详情按包名在全部一方功能与已安装的插件里找，不按上面过滤过的行：刚打开的插件在界面一半注册之前没有功能元数据，会暂时落进
  // 「当前不可配置」。
  const detailFeature = detail && !availability.unavailable(detail)
      ? state.features.find((plugin) => plugin.name === detail)
      : undefined,
    detailPlugin = detail ? state.plugins.find((plugin) => plugin.name === detail) : undefined;
  if (detailFeature) return <FeatureDetail row={{ kind: "feature", plugin: detailFeature }} />;
  if (detailPlugin) return <FeatureDetail row={{ kind: "plugin", plugin: detailPlugin }} />;
  // 开关在详情页里、失败时当场提示，这里只看读列表有没有失败
  const listFailed = state.loaded && !!state.listError;
  return (
    <SettingsPage
      title={t("settings.features.title")}
      description={t("settings.features.description")}
    >
      {/* 读取中与读取失败是整页态，不进卡片 */}
      {!state.loaded ? (
        <SettingsGroup variant="plain">
          <p role="status" className="text-sm text-muted-foreground">
            {t("settings.pluginManager.loading")}
          </p>
        </SettingsGroup>
      ) : listFailed ? (
        <SettingsGroup variant="plain">
          <div className="flex items-center gap-3">
            <p role="alert" className="text-sm text-destructive">
              {t("settings.pluginManager.listFailed")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-2 px-3"
              onClick={() => void manager.refresh()}
            >
              <IconRefresh className="size-4" />
              {t("settings.pluginManager.retry")}
            </Button>
          </div>
        </SettingsGroup>
      ) : (
        <>
          {ftaiFeatures.length > 0 && (
            <SettingsGroup
              title={t("settings.features.ftaiGroup")}
              description={t("settings.features.ftaiDescription")}
            >
              {ftaiFeatures.map(({ row: { plugin }, internal }) => (
                <SettingsRow
                  key={plugin.name}
                  title={localized(plugin.title)}
                  description={localized(plugin.description)}
                  titleSuffix={internal ? <InternalUserMark /> : undefined}
                  onOpen={() => shell.setSettingsDetail(plugin.name)}
                  action={
                    <span className="text-sm text-muted-foreground">
                      {t(
                        plugin.enabled
                          ? "settings.features.status.on"
                          : "settings.features.status.off",
                      )}
                    </span>
                  }
                />
              ))}
            </SettingsGroup>
          )}
          {installedPlugins.length > 0 && (
            <SettingsGroup
              title={t("settings.features.pluginsGroup")}
              description={t("settings.features.pluginsDescription")}
            >
              {installedPlugins.map(({ plugin, internal }) => (
                <SettingsRow
                  key={plugin.name}
                  title={localized(plugin.title) || plugin.name}
                  description={managedDescription(plugin, t, locale())}
                  titleSuffix={internal ? <InternalUserMark /> : undefined}
                  onOpen={() => shell.setSettingsDetail(plugin.name)}
                  action={
                    <span className="text-sm text-muted-foreground">
                      {t(
                        plugin.enabled
                          ? "settings.features.status.enabled"
                          : "settings.features.status.disabled",
                      )}
                    </span>
                  }
                />
              ))}
            </SettingsGroup>
          )}
          {/* 开着却没拿到功能元数据（界面一半没注册上）：不知道它能不能关、有没有设置，只列出来，不给入口 */}
          {unavailableFeatures.length > 0 && (
            <SettingsGroup title={t("settings.features.unavailableGroup")}>
              {unavailableFeatures.map(({ row: { plugin } }) => (
                <SettingsRow
                  key={plugin.name}
                  title={localized(plugin.title)}
                  description={localized(plugin.description)}
                  action={
                    <span className="text-sm text-muted-foreground">
                      {t("settings.features.status.unavailable")}
                    </span>
                  }
                />
              ))}
            </SettingsGroup>
          )}
        </>
      )}
      {app.pluginTrust && <PluginTrustGroups access={app.pluginTrust} />}
      {credentialAccess && <CredentialAccessGroup access={credentialAccess} />}
    </SettingsPage>
  );
}

/**
 * 「插件权限」（docs/rust-host/plugin-capabilities.md）：用户按插件给过的危险能力（切到完全访问、代答审批、FTShare 令牌），能撤销；
 * 插件第一次要用时会先问，所以这里只列给过的。FTShare 令牌的授权按插件 × 用户记，只列当前用户的。另有插件网页接口收的可信 Host（默认只收本机）。进页面时读一次宿主的设置，没读到时不显示。
 * 可信 Host 的写法由宿主核对，不对时在输入框下面就地提示。
 */
function PluginTrustGroups({ access }: { access: ReactPluginTrust }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    { trust, busy } = useStore(access.store),
    user = useStore(app.identity, (state) => state.account?.user?.id);
  const [host, setHost] = useState(""),
    [invalid, setInvalid] = useState(false);
  useEffect(() => {
    void access.refresh();
  }, [access]);
  if (!trust) return null;
  const grants = grantsForUser(trust.grants, user);
  return (
    <>
      <SettingsGroup
        title={t("settings.pluginManager.trust.group")}
        description={t("settings.pluginManager.trust.groupDescription")}
      >
        {grants.length === 0 ? (
          <SettingsRow title={t("settings.pluginManager.trust.noGrants")} />
        ) : (
          grants.map((grant) => {
            const params = { plugin: grant.plugin, capability: capabilityLabel(grant.capability, t) };
            return (
              <SettingsRow
                key={`${grant.plugin}\0${grant.capability}`}
                title={params.capability}
                truncateTitle
                description={t("settings.pluginManager.trust.granted", params)}
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 shrink-0 gap-2 px-3"
                    disabled={busy}
                    aria-label={t("settings.pluginManager.trust.revokeLabel", params)}
                    onClick={() => void access.revoke(grant.plugin, grant.capability, grant.user)}
                  >
                    {t("settings.pluginManager.trust.revoke")}
                  </Button>
                }
              />
            );
          })
        )}
      </SettingsGroup>
      <SettingsGroup
        title={t("settings.pluginManager.trust.hostsGroup")}
        description={t("settings.pluginManager.trust.hostsDescription")}
      >
        {trust.trustedHosts.map((entry) => (
          <SettingsRow
            key={entry}
            title={entry}
            truncateTitle
            action={
              <Button
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={busy}
                aria-label={t("settings.pluginManager.trust.removeLabel", { host: entry })}
                onClick={() => void access.removeHost(entry)}
              >
                {t("settings.pluginManager.trust.remove")}
              </Button>
            }
          />
        ))}
        <SettingsRow
          title={t("settings.pluginManager.trust.addHost")}
          content={
            <>
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!host.trim() || busy) return;
                  void access.addHost(host).then((result) => {
                    setInvalid(result === "invalid");
                    if (result === "saved") setHost("");
                  });
                }}
              >
                <Input
                  value={host}
                  className="h-8"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={t("settings.pluginManager.trust.addHost")}
                  aria-invalid={invalid}
                  placeholder={t("settings.pluginManager.trust.hostPlaceholder")}
                  onChange={(event) => {
                    setHost(event.target.value);
                    setInvalid(false);
                  }}
                />
                <Button
                  type="submit"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 gap-2 px-3"
                  disabled={!host.trim() || busy}
                >
                  {t("settings.pluginManager.trust.add")}
                </Button>
              </form>
              {invalid && (
                <p role="alert" className="text-xs text-destructive">
                  {t("settings.pluginManager.trust.invalidHost")}
                </p>
              )}
            </>
          }
        />
      </SettingsGroup>
    </>
  );
}

/**
 * 插件读别人保管的凭据的允许：还没允许的请求在前（可以允许），已允许的在后（可以撤销）。没有条目时不出现。
 * 请求只在这次运行里，宿主重启后插件再读到时重新出现。
 */
function CredentialAccessGroup({ access }: { access: ReactCredentialAccess }) {
  const { t } = useCoreMessages(),
    { snapshot, busy } = useStore(access.store);
  const rows = [
    ...snapshot.requests.map((entry) => ({ entry, granted: false })),
    ...snapshot.grants.map((entry) => ({ entry, granted: true })),
  ];
  if (!rows.length) return null;
  return (
    <SettingsGroup
      title={t("settings.pluginManager.credentials.group")}
      description={t("settings.pluginManager.credentials.groupDescription")}
    >
      {rows.map(({ entry, granted }) => {
        const pending = busy.has(credentialAccessKey(entry));
        const params = { plugin: entry.plugin, reference: entry.reference };
        return (
          <SettingsRow
            key={`${granted ? "grant" : "request"}:${credentialAccessKey(entry)}`}
            title={entry.reference}
            truncateTitle
            description={t(
              granted
                ? "settings.pluginManager.credentials.granted"
                : "settings.pluginManager.credentials.requested",
              params,
            )}
            action={
              <Button
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={pending}
                aria-label={t(
                  granted
                    ? "settings.pluginManager.credentials.revokeLabel"
                    : "settings.pluginManager.credentials.allowLabel",
                  params,
                )}
                onClick={() =>
                  void (granted ? access.revoke(entry) : access.allow(entry))
                }
              >
                {pending && <IconLoader2 className="size-4 animate-spin" />}
                {t(
                  granted
                    ? "settings.pluginManager.credentials.revoke"
                    : "settings.pluginManager.credentials.allow",
                )}
              </Button>
            }
          />
        );
      })}
    </SettingsGroup>
  );
}
