import { useEffect, type ComponentProps } from "react";
import { useStore } from "zustand";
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
import { Spinner } from "../ui/Spinner";
import { cn } from "@/lib/utils";

const PROXY_MODES = ["off", "system", "manual"] as const satisfies readonly ProxyMode[];
const PLUGIN_REGISTRIES = ["npmmirror", "npmjs"] as const satisfies readonly PluginRegistry[];

/** 手动代理表单的一个字段：标签用 htmlFor 关联输入框，不再另写 aria-label。 */
function ProxyField({
  id,
  label,
  hint,
  full,
  ...input
}: { label: string; hint?: string; full?: boolean; id: string } & ComponentProps<typeof Input>) {
  return (
    <div className={cn("settings-network-field", full && "is-full")}>
      <label htmlFor={id} className="settings-network-field-label">
        {label}
      </label>
      <Input id={id} {...input} />
      {hint && <span className="settings-network-field-hint">{hint}</span>}
    </div>
  );
}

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
    // 提示只针对已应用的配置；表单切换了模式但未保存时不展示。
    modeApplied = form.mode === applied?.mode,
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
                const mode = PROXY_MODES.find((item) => item === value);
                if (mode) void controller.mode(mode);
              }}
              options={PROXY_MODES.map((value) => ({
                value,
                labelKey: `settings.network.mode.${value}`,
              }))}
              groupLabel={t("settings.network.mode.label")}
            />
          }
        />
        {modeApplied && applied?.mode === "system" && (
          <SettingsRow
            title={t("settings.network.resolved.label")}
            action={
              <span className="settings-network-resolved">
                {formatResolvedProxies(applied.resolved, t)}
              </span>
            }
          />
        )}
        {modeApplied && applied?.systemUsesPac && (
          <SettingsRow
            title={t("settings.network.pacWarning")}
            className="settings-row-attention"
          />
        )}
        {modeApplied && applied?.socksUnsupported && (
          <SettingsRow
            title={t("settings.network.socksWarning")}
            className="settings-row-attention"
          />
        )}
        {form.mode === "manual" && (
          <div className="settings-network-form">
            <div className="settings-network-grid">
              <ProxyField
                full
                id="network-proxy-url"
                label={t("settings.network.url.label")}
                type="text"
                autoComplete="off"
                value={form.url}
                onChange={(event) =>
                  controller.update({ url: event.target.value })
                }
                placeholder={t("settings.network.url.placeholder")}
              />
              <ProxyField
                id="network-proxy-username"
                label={t("settings.network.username.label")}
                type="text"
                autoComplete="off"
                value={form.username}
                onChange={(event) =>
                  controller.update({ username: event.target.value })
                }
                placeholder={t("settings.network.username.placeholder")}
              />
              <ProxyField
                id="network-proxy-password"
                label={t("settings.network.password.label")}
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(event) =>
                  controller.update({ password: event.target.value })
                }
                placeholder={t("settings.network.password.placeholder")}
              />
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
                      size="md"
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
              <ProxyField
                full
                id="network-proxy-no-proxy"
                label={t("settings.network.noProxy.label")}
                hint={t("settings.network.noProxy.hint")}
                value={form.noProxy}
                onChange={(event) =>
                  controller.update({ noProxy: event.target.value })
                }
                placeholder={t("settings.network.noProxy.placeholder")}
              />
            </div>
            <div className="settings-network-form-footer">
              <span className="settings-network-field-hint">
                {t("settings.network.saveManual.hint")}
              </span>
              <Button
                size="md"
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
              className="font-mono"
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
              size="md"
              disabled={state.testing || !state.testUrl.trim()}
              onClick={() => {
                void controller.test();
              }}
            >
              {state.testing && <Spinner />}
              {t("settings.network.test.label")}
            </Button>
          </div>
          <div className="settings-network-quick">
            <span className="text-xs text-muted-foreground">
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
                className={cn(
                  "settings-quick-fill-pill focus-ring",
                  state.testUrl === url && "is-active",
                )}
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
              {state.testing && <Spinner />}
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
              const next = PLUGIN_REGISTRIES.find((item) => item === value);
              if (!next) return;
              manager
                .setRegistry(next)
                .catch(() =>
                  app.foundation.notices.showNotice(
                    "error",
                    t("settings.network.pluginRegistry.saveFailed"),
                  ),
                );
            }}
            options={PLUGIN_REGISTRIES.map((value) => ({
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
