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
import { Button } from "../ui/Button";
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
      {/* 代理模式、当前生效状态与手动配置表单收拢在同一张「代理」卡片内，避免孤岛卡片割裂。 */}
      <SettingsGroup title={t("settings.network.proxyGroup")}>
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
            action={
              <span className="settings-network-resolved">
                {formatResolvedProxies(applied.resolved, t)}
              </span>
            }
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
        {form.mode === "manual" && (
          <div className="settings-network-form">
            <div className="settings-network-grid">
              <div className="settings-network-field is-full">
                <label
                  htmlFor="network-proxy-url"
                  className="settings-network-field-label"
                >
                  {t("settings.network.url.label")}
                </label>
                <Input
                  id="network-proxy-url"
                  className="h-8"
                  type="text"
                  autoComplete="off"
                  value={form.url}
                  onChange={(event) =>
                    controller.update({ url: event.target.value })
                  }
                  aria-label={t("settings.network.url.label")}
                  placeholder={t("settings.network.url.placeholder")}
                />
              </div>
              <div className="settings-network-field">
                <label
                  htmlFor="network-proxy-username"
                  className="settings-network-field-label"
                >
                  {t("settings.network.username.label")}
                </label>
                <Input
                  id="network-proxy-username"
                  className="h-8"
                  type="text"
                  autoComplete="off"
                  value={form.username}
                  onChange={(event) =>
                    controller.update({ username: event.target.value })
                  }
                  aria-label={t("settings.network.username.label")}
                  placeholder={t("settings.network.username.placeholder")}
                />
              </div>
              <div className="settings-network-field">
                <label
                  htmlFor="network-proxy-password"
                  className="settings-network-field-label"
                >
                  {t("settings.network.password.label")}
                </label>
                <Input
                  id="network-proxy-password"
                  className="h-8"
                  type="password"
                  autoComplete="new-password"
                  value={form.password}
                  onChange={(event) =>
                    controller.update({ password: event.target.value })
                  }
                  aria-label={t("settings.network.password.label")}
                  placeholder={t("settings.network.password.placeholder")}
                />
              </div>
              {applied?.hasPassword && (
                <div className="settings-network-field is-full">
                  <div className="settings-network-stored-pass">
                    <div className="min-w-0">
                      <div className="settings-network-field-label">
                        {t("settings.network.password.stored")}
                      </div>
                      <div className="settings-network-field-hint">
                        {t("settings.network.password.clearHint")}
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 gap-2 px-3"
                      disabled={state.saving}
                      onClick={() => {
                        void controller.clearPassword();
                      }}
                    >
                      {t("settings.network.password.clear")}
                    </Button>
                  </div>
                </div>
              )}
              <div className="settings-network-field is-full">
                <label
                  htmlFor="network-proxy-no-proxy"
                  className="settings-network-field-label"
                >
                  {t("settings.network.noProxy.label")}
                </label>
                <Input
                  id="network-proxy-no-proxy"
                  className="h-8"
                  value={form.noProxy}
                  onChange={(event) =>
                    controller.update({ noProxy: event.target.value })
                  }
                  aria-label={t("settings.network.noProxy.label")}
                  placeholder={t("settings.network.noProxy.placeholder")}
                />
                <span className="settings-network-field-hint">
                  {t("settings.network.noProxy.hint")}
                </span>
              </div>
            </div>
            <div className="settings-network-form-footer">
              <span className="settings-network-field-hint">
                {t("settings.network.saveManual.hint")}
              </span>
              <Button
                size="sm"
                className="h-8 shrink-0 gap-2 px-4"
                disabled={saveDisabled}
                onClick={() => {
                  void controller.save();
                }}
              >
                {t("settings.network.save")}
              </Button>
            </div>
          </div>
        )}
      </SettingsGroup>
      {/* 连接测试合并为单行「地址输入 + 测试按钮」与快速填写胶囊，测试状态仅在运行或返回后展开。 */}
      <SettingsGroup
        title={t("settings.network.test.group")}
        description={t("settings.network.test.urlHint")}
      >
        <div className="settings-network-test">
          <div className="settings-network-test-bar">
            <Input
              className="h-8 font-mono"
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
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-1.5 px-3"
              disabled={state.testing || !state.testUrl.trim()}
              onClick={() => {
                void controller.test();
              }}
            >
              {state.testing && <IconLoader2 className="size-3.5 animate-spin" />}
              {t("settings.network.test.label")}
            </Button>
          </div>
          <div className="settings-network-quick">
            <span className="text-2xs text-muted-foreground">
              {t("settings.network.test.quickFill")}
            </span>
            {[
              ...(internal && internalTestUrl ? [internalTestUrl] : []),
              "https://api.github.com",
              "https://huggingface.co",
              "https://query1.finance.yahoo.com",
            ].map((url) => (
              <button
                key={url}
                type="button"
                className={`settings-quick-fill-pill soft-ring focus-visible:soft-ring-active${state.testUrl === url ? " is-active" : ""}`}
                onClick={() => controller.setTestUrl(url)}
              >
                <span>{url}</span>
                {internalTestUrl !== null && url === internalTestUrl && (
                  <InternalUserMark />
                )}
              </button>
            ))}
          </div>
          {(state.testing || summary) && (
            <div className="settings-network-result" role="status">
              {state.testing && (
                <IconLoader2 className="size-3.5 shrink-0 animate-spin" />
              )}
              <span>
                {state.testing ? t("settings.network.test.running") : summary}
              </span>
            </div>
          )}
        </div>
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
