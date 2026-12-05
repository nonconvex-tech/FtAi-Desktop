import { useEffect } from "react";
import { useStore } from "zustand";
import { IconLoader2 } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  formatResolvedProxies,
  localizeVerdict,
  type ProxyMode,
} from "@/services/network-proxy.service";
import type { PluginRegistry } from "@/services/plugin-manager.service";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { SettingsSegmented } from "./SettingsSegmented";
import { InternalUserMark } from "./AccountSettings";
import { useInternalNetworkTestUrl } from "@/lib/internal-sso-registry";
import { Button } from "@ftai/design-system";
import { Input } from "../ui/Input";

export function NetworkSettings() {
  const app = useApplication(),
    controller = app.networkSettings!,
    state = useStore(controller.store),
    internal = useStore(app.identity, (state) => state.account?.internal),
    internalTestUrl = useInternalNetworkTestUrl(),
    messages = useCoreMessages(),
    { t } = messages;
  useEffect(() => controller.open(!!internal), [controller, internal]);
  const form = state.form,
    applied = state.applied,
    // 只有提交类按钮禁用；读取、保存期间的模式切换与输入由 store 忽略。
    saveDisabled =
      state.saving || state.loading || state.loadFailed || !applied;
  const result = state.result,
    summary = result
      ? [
          t(localizeVerdict(result.verdict)),
          // 耗时分两档：不足 1 秒用毫秒，否则用两位小数的秒；单位交给 Intl。
          state.duration === null
            ? ""
            : state.duration < 1000
              ? messages.n(state.duration, {
                  style: "unit",
                  unit: "millisecond",
                  unitDisplay: "narrow",
                })
              : messages.n(state.duration / 1000, {
                  style: "unit",
                  unit: "second",
                  unitDisplay: "narrow",
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                }),
          result.proxy
            ? t("settings.network.test.viaProxy", { proxy: result.proxy })
            : t("settings.network.test.direct"),
          result.source ? t(`settings.network.source.${result.source}`) : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : undefined;
  return (
    <SettingsPage
      title={t("settings.network.title")}
      description={t("settings.network.description")}
    >
      <SettingsGroup>
        <SettingsRow
          title={t("settings.network.mode.label")}
          description={t(`settings.network.mode.${form.mode}Hint`)}
          action={
            <SettingsSegmented
              messages={messages}
              value={form.mode}
              onValueChange={(value) => {
                void controller.mode(value as ProxyMode);
              }}
              options={["off", "system", "manual"].map((value) => ({
                value,
                labelKey: `settings.network.mode.${value}`,
              }))}
              groupLabel={t("settings.network.mode.label")}
            />
          }
        />
        {form.mode === "system" && applied?.mode === "system" && (
          <SettingsRow
            title={t("settings.network.resolved.label")}
            description={formatResolvedProxies(applied.resolved, t)}
          />
        )}
        {form.mode === "system" && applied?.systemUsesPac && (
          <SettingsRow
            title={t("settings.network.pacWarning")}
            className="settings-row-attention"
          />
        )}
        {applied?.socksUnsupported && form.mode === applied.mode && (
          <SettingsRow
            title={t("settings.network.socksWarning")}
            className="settings-row-attention"
          />
        )}
      </SettingsGroup>
      {form.mode === "manual" && (
        <SettingsGroup>
          {(["url", "username", "password"] as const).map((field) => (
            <SettingsRow
              key={field}
              title={t(`settings.network.${field}.label`)}
              action={
                <Input
                  className="h-8 w-72"
                  type={field === "password" ? "password" : "text"}
                  autoComplete={field === "password" ? "new-password" : "off"}
                  value={form[field]}
                  onChange={(event) =>
                    controller.update({ [field]: event.target.value })
                  }
                  aria-label={t(`settings.network.${field}.label`)}
                  placeholder={t(`settings.network.${field}.placeholder`)}
                />
              }
            />
          ))}
          {applied?.hasPassword && (
            <SettingsRow
              title={t("settings.network.password.stored")}
              description={t("settings.network.password.clearHint")}
              action={
                <Button
                  variant="outline"
                  size="lg"
                  className="h-8 shrink-0 gap-2 px-3"
                  disabled={state.saving}
                  onClick={() => {
                    void controller.clearPassword();
                  }}
                >
                  {t("settings.network.password.clear")}
                </Button>
              }
            />
          )}
          <SettingsRow
            title={t("settings.network.noProxy.label")}
            description={t("settings.network.noProxy.hint")}
            action={
              <Input
                className="h-8 w-72"
                value={form.noProxy}
                onChange={(event) =>
                  controller.update({ noProxy: event.target.value })
                }
                aria-label={t("settings.network.noProxy.label")}
                placeholder={t("settings.network.noProxy.placeholder")}
              />
            }
          />
          <SettingsRow
            title={t("settings.network.saveManual.label")}
            description={t("settings.network.saveManual.hint")}
            action={
              <Button
                variant="primary"
                size="lg"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={saveDisabled}
                onClick={() => {
                  void controller.save();
                }}
              >
                {t("settings.network.save")}
              </Button>
            }
          />
        </SettingsGroup>
      )}
      <SettingsGroup>
        <SettingsRow
          title={t("settings.network.test.urlLabel")}
          description={t("settings.network.test.urlHint")}
          action={
            <Input
              className="h-8 w-72"
              value={state.testUrl}
              onChange={(event) => controller.setTestUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void controller.test();
                }
              }}
              aria-label={t("settings.network.test.urlLabel")}
              placeholder={t("settings.network.test.urlPlaceholder")}
            />
          }
          content={
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-2xs text-muted-foreground">
                {t("settings.network.test.quickFill")}
              </span>
              {[
                ...(internal && internalTestUrl ? [internalTestUrl] : []),
                "https://api.github.com",
                "https://huggingface.co",
                "https://query1.finance.yahoo.com",
              ].map((url) => (
                <Button
                  key={url}
                  variant="outline"
                  size="md"
                  className={`h-6 gap-1.5 rounded-full px-2.5 font-mono text-2xs ${state.testUrl === url ? "border-primary/60 bg-primary/10 font-medium text-link" : "text-muted-foreground hover:text-foreground"}`}
                  onClick={() => controller.setTestUrl(url)}
                >
                  <span>{url}</span>
                  {internalTestUrl !== null && url === internalTestUrl && (
                    <InternalUserMark />
                  )}
                </Button>
              ))}
            </div>
          }
        />
        <SettingsRow
          title={t("settings.network.test.label")}
          description={
            state.testing ? t("settings.network.test.running") : summary
          }
          action={
            <Button
              variant="outline"
              size="lg"
              className="h-8 shrink-0 gap-2 px-3"
              disabled={state.testing || !state.testUrl.trim()}
              onClick={() => {
                void controller.test();
              }}
            >
              {state.testing && <IconLoader2 className="size-4 animate-spin" />}
              {t("settings.network.test.label")}
            </Button>
          }
        />
      </SettingsGroup>
      {app.pluginManagement && <PluginRegistryGroup />}
    </SettingsPage>
  );
}

/**
 * 「下载源」：TS 插件、数据源与 npm 来源的能力包从哪个 npm 源安装，默认 npmmirror。切换当场生效，
 * 之后的安装就用新源；已装的不受影响。没读到宿主的设置时不显示。
 */
export function PluginRegistryGroup() {
  const app = useApplication(),
    manager = app.pluginManagement!,
    registry = useStore(manager.store, (state) => state.registry),
    messages = useCoreMessages(),
    { t } = messages;
  useEffect(() => {
    void manager.loadRegistry();
  }, [manager]);
  if (!registry) return null;
  return (
    <SettingsGroup title={t("settings.network.pluginRegistry.group")}>
      <SettingsRow
        title={t("settings.network.pluginRegistry.label")}
        description={t("settings.network.pluginRegistry.description")}
        action={
          <SettingsSegmented
            messages={messages}
            value={registry}
            onValueChange={(value) => {
              manager
                .setRegistry(value as PluginRegistry)
                .catch(() =>
                  app.foundation.notices.showNotice(
                    "error",
                    t("settings.network.pluginRegistry.saveFailed"),
                  ),
                );
            }}
            options={(["npmmirror", "npmjs"] as const).map((value) => ({
              value,
              labelKey: `settings.network.pluginRegistry.${value}`,
            }))}
            groupLabel={t("settings.network.pluginRegistry.label")}
          />
        }
      />
    </SettingsGroup>
  );
}
