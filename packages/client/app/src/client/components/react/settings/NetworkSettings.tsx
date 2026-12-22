import { useEffect } from "react";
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
import { InternalUserMark } from "./AccountSettings";
import { useInternalNetworkTestUrl } from "@/lib/internal-sso-registry";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Spinner } from "../ui/Spinner";

const PROXY_MODES = ["off", "system", "manual"] as const satisfies readonly ProxyMode[];
const PLUGIN_REGISTRIES = ["npmmirror", "npmjs"] as const satisfies readonly PluginRegistry[];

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
            <SegmentedControl
              role="radiogroup"
              equalWidth
              value={form.mode}
              onValueChange={(mode) => void controller.mode(mode)}
              options={PROXY_MODES.map((value) => ({
                value,
                label: t(`settings.network.mode.${value}`),
              }))}
              label={t("settings.network.mode.label")}
            />
          }
        />
        {modeApplied && applied?.mode === "system" && (
          <SettingsRow
            title={t("settings.network.resolved.label")}
            action={
              <span className="text-right text-sm tabular-nums text-muted-foreground">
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
          <div className="flex flex-col gap-4 p-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field className="sm:col-span-2" label={t("settings.network.url.label")}>
                {(id) => (
                  <Input
                    id={id}
                    autoComplete="off"
                    value={form.url}
                    onChange={(event) => controller.update({ url: event.target.value })}
                    placeholder={t("settings.network.url.placeholder")}
                  />
                )}
              </Field>
              <Field label={t("settings.network.username.label")}>
                {(id) => (
                  <Input
                    id={id}
                    autoComplete="off"
                    value={form.username}
                    onChange={(event) => controller.update({ username: event.target.value })}
                    placeholder={t("settings.network.username.placeholder")}
                  />
                )}
              </Field>
              <Field label={t("settings.network.password.label")}>
                {(id) => (
                  <Input
                    id={id}
                    type="password"
                    autoComplete="new-password"
                    value={form.password}
                    onChange={(event) => controller.update({ password: event.target.value })}
                    placeholder={t("settings.network.password.placeholder")}
                  />
                )}
              </Field>
              {applied?.hasPassword && (
                <div className="flex items-center justify-between gap-3 sm:col-span-2">
                  <div className="min-w-0 text-sm font-medium">
                    {t("settings.network.password.stored")}
                    <p className="text-xs font-normal text-muted-foreground">
                      {t("settings.network.password.clearHint")}
                    </p>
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
              )}
              <Field
                className="sm:col-span-2"
                label={t("settings.network.noProxy.label")}
                hint={t("settings.network.noProxy.hint")}
              >
                {(id) => (
                  <Input
                    id={id}
                    value={form.noProxy}
                    onChange={(event) => controller.update({ noProxy: event.target.value })}
                    placeholder={t("settings.network.noProxy.placeholder")}
                  />
                )}
              </Field>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-(--settings-card-divider) pt-3">
              <p className="text-xs text-muted-foreground">
                {t("settings.network.saveManual.hint")}
              </p>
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
        <div className="flex flex-col gap-3 p-4">
          <div className="flex items-center gap-2">
            <Input
              className="min-w-0 flex-1 font-mono"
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
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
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
                size="xs"
                className="font-mono"
                onClick={() => controller.setTestUrl(url)}
              >
                {url}
                {internalTestUrl !== null && url === internalTestUrl && (
                  <InternalUserMark />
                )}
              </Button>
            ))}
          </div>
          {(state.testing || summary) && (
            <div
              role="status"
              className="flex items-center gap-1.5 border-t border-(--settings-card-divider) pt-3 text-xs text-muted-foreground"
            >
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
          <SegmentedControl
            role="radiogroup"
            equalWidth
            value={registry}
            onValueChange={(next) =>
              void manager
                .setRegistry(next)
                .catch(() =>
                  app.foundation.notices.showNotice(
                    "error",
                    t("settings.network.pluginRegistry.saveFailed"),
                  ),
                )
            }
            options={PLUGIN_REGISTRIES.map((value) => ({
              value,
              label: t(`settings.network.pluginRegistry.${value}`),
            }))}
            label={t("settings.network.pluginRegistry.label")}
          />
        }
      />
    </SettingsGroup>
  );
}
