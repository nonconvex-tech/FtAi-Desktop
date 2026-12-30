import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFeatureAvailability } from "@/composables/react/useFeatureAvailability";
import { useFeatureSwitch } from "@/composables/react/useFeatureSwitch";
import { useShell } from "@/composables/react/useShell";
import { isFeatureKey } from "@/lib/feature-ids";
import type { ManagedPlugin } from "@/services/plugin-manager.service";
import type { FeatureRow } from "@/stores/react/plugin-management";
import { FeatureSlot } from "../FeatureSlot";
import { Button } from "../ui/Button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/Dialog";
import { Switch } from "../ui/Switch";
import { InternalUserMark } from "./AccountSettings";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPage, SettingsPageLead, SettingsParentBack } from "./SettingsPage";
import { SettingsRow } from "./SettingsRow";

/** 包里按小写语言 id 给的显示信息：先找完整 id，再找语言，最后用 `en`。 */
export function localized<T>(values: Readonly<Record<string, T>> | null, locale: string): T | undefined {
  const id = locale.toLowerCase();
  return values?.[id] ?? values?.[id.split("-")[0]!] ?? values?.en;
}

/** 名称与说明；没有时是空串。 */
export function localizedText(text: Readonly<Record<string, string>> | null, locale: string) {
  return localized(text, locale) ?? "";
}

/** 应用没有插件管理时的空订阅；稳定引用，避免 useSyncExternalStore 每次渲染重新订阅。 */
const NO_SUBSCRIBE = () => () => {};

/** 「功能与插件」列出的这个一方功能插件；第三方插件与常开的功能不在里面，列表还没读到时也是 undefined。 */
export function useFeaturePlugin(name: string | undefined) {
  const manager = useApplication().pluginManagement;
  return useSyncExternalStore(
    manager?.store.subscribe ?? NO_SUBSCRIBE,
    () => manager?.store.getState().features.find((plugin) => plugin.name === name),
  );
}

/** 「功能与插件」里包名为 `name` 的那一行：一方功能或已安装的第三方插件；不在页里（常开的功能、列表还没读到）时为 undefined。 */
export function useFeatureRow(name: string | undefined): FeatureRow | undefined {
  const manager = useApplication().pluginManagement,
    feature = useFeaturePlugin(name),
    plugin = useSyncExternalStore(
      manager?.store.subscribe ?? NO_SUBSCRIBE,
      () => manager?.store.getState().plugins.find((plugin) => plugin.name === name),
    );
  return useMemo(
    () => (feature ? { kind: "feature", plugin: feature } : plugin ? { kind: "plugin", plugin } : undefined),
    [feature, plugin],
  );
}

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 装着的第三方插件的说明：加载失败与契约问题优先，其余是包里的说明。 */
export function managedDescription(plugin: ManagedPlugin, t: Translate, locale: string) {
  if (plugin.missingService)
    return t("settings.pluginManager.serviceUnavailable", {
      service: `ctx.${plugin.missingService}`,
    });
  if (plugin.problemDetail)
    return t("settings.pluginManager.loadFailed", {
      detail: plugin.problemDetail,
    });
  if (plugin.problem) return t("settings.pluginManager.problem", { code: plugin.problem });
  if (plugin.contractIssue)
    return t(`settings.pluginManager.contractIssue.${plugin.contractIssue}`, {
      rows: plugin.rows?.join(", ") ?? "",
    });
  return localizedText(plugin.description, locale);
}

/**
 * 「功能与插件」一行的详情页：第一张卡片是这一行的开关，下面是插件自己的设置页，没有设置页的只有开关（有功能页的在页头放「打开」）。
 * 两个位置都画它：「功能与插件」里这一行的详情（按包名），以及输入框、「插件」Tab 等入口直达的插件设置页 `feature:<id>`。
 * `standalone` 是占侧栏的独立页（目前只有电脑操控）：没有父页可返回。
 *
 * 一方功能常驻：开关只停它的工作部分，插件的设置页关着也在、也能改。关着时开关下面列出
 * 包里写的开启说明（`enableNotice`），按下即开启，不另弹确认。电脑操控不常驻：关着时它的设置页不在，只剩开关。
 * 第三方插件的开关停用两半，关着时界面一半不在，设置页随之没有；更新、卸载与说明在「插件」Tab，开关下面给一个去那里的入口。
 * 两种行都一样：从这里打开、有功能页的接着打开功能页，用户马上看到它在做什么或要处理的事。
 *
 * 包里写了停用说明（`disableNotice`，目前只有主动助理）的一方功能不用开关：开着时是红色「停用」按钮，按下先弹确认框（正文就是
 * 这段说明），关着时是「启用」按钮，按下即开启。停用后入口会消失的功能用它，让用户知道入口去了哪、怎么找回来。
 *
 * `trailing` 是核心要接在开关卡后面的内容，只在应用自己画整页（插件没有设置页或已停用）时画；插件有设置页时由插件自己摆
 * （电脑操控页的 Chrome 扩展分组：开着时插件经内部 SDK 画在页面最下面，关着时由这里补上）。
 */
export function FeatureDetail({
  row,
  featureId,
  standalone = false,
  trailing,
}: {
  row: FeatureRow;
  featureId?: string;
  standalone?: boolean;
  trailing?: ReactNode;
}) {
  const { plugin } = row,
    shell = useShell(),
    { t, locale } = useCoreMessages(),
    { busy, setEnabled } = useFeatureSwitch(row),
    availability = useFeatureAvailability(),
    registrations = useStore(shell.features.registry.store, (state) => state.registrations).filter(
      (registration) => registration.owner === plugin.name,
    );
  useStore(shell.features.store, (state) => state.revision);
  // 第三方插件的包里可以没有显示信息，用包名
  const title = localizedText(plugin.title, locale()) || plugin.name,
    description = row.kind === "plugin" ? managedDescription(row.plugin, t, locale()) : localizedText(row.plugin.description, locale()),
    settings = registrations.find(
      (registration) =>
        (featureId === undefined || registration.feature.id === featureId) &&
        shell.features.canOpenSettings(registration),
    ),
    page = registrations.find(
      (registration) => (registration.feature.view?.more || registration.feature.view?.renderWhenOff) && shell.features.canOpen(registration),
    ),
    notice = row.kind === "plugin" || row.plugin.enabled ? [] : (localized(row.plugin.enableNotice ?? null, locale()) ?? []),
    disableNotice = row.kind === "feature" ? localized(row.plugin.disableNotice ?? null, locale()) : undefined,
    internal = registrations.some(({ feature }) => feature.view?.internal || feature.mode?.view.internal || feature.settings?.internal)
      || availability.internalMark(plugin.name),
    // 顶层模式在功能关着时不出现，不能说入口还在
    modeOnly = registrations.some(({ feature }) => feature.mode && !feature.mode.view.renderWhenOff && !feature.view);
  // 上一步是这个插件的功能页时退回功能页，其余回到「功能与插件」的列表。
  const back = () => shell.backFromFeatureSettings(registrations.map(({ feature }) => feature.id));
  // 打开之后等列表读到开着再打开功能页（开关失败或离开这一页就作罢）
  const [opening, setOpening] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  useEffect(() => {
    if (!opening || !page || !plugin.enabled) return;
    setOpening(false);
    shell.openView(page.feature.id);
  }, [opening, page, plugin.enabled, shell]);
  async function toggle(enabled: boolean) {
    // 直达的插件设置页 `feature:<id>` 换到这一行在「功能与插件」里的详情（画的是同一页）：不常驻的插件（电脑操控、第三方插件）
    // 一停用设置页就不在，壳会退回「常规」。独立页（占侧栏的电脑操控）不换页：这一页由核心侧栏表常驻，绕开这一步正是为了不跳走。
    if (!enabled && !standalone && isFeatureKey(shell.store.getState().settings?.page ?? "")) shell.openSettings("features", plugin.name);
    if ((await setEnabled(enabled)) && enabled) setOpening(true);
  }
  const lead = (
    <SettingsGroup>
      {row.kind === "plugin" ? (
        <>
          {/* 开发中的插件没有开关（宿主拒绝开关它），不要了在能力中心卸载 */}
          {row.plugin.dev ? (
            <SettingsRow
              title={t("settings.features.detail.developing")}
              description={t("settings.features.detail.developingDescription")}
            />
          ) : (
            <SettingsRow
              title={t("settings.features.detail.enablePlugin")}
              description={t("settings.features.detail.enablePluginDescription")}
              action={
                <Switch
                  checked={plugin.enabled}
                  disabled={busy}
                  aria-label={t("settings.pluginManager.toggleLabel", { name: title })}
                  onCheckedChange={(enabled) => void toggle(enabled)}
                />
              }
            />
          )}
          <SettingsRow
            title={t("settings.features.detail.manage")}
            description={t("settings.features.detail.manageDescription")}
            action={
              <Button
                variant="outline"
                aria-label={t("settings.features.detail.manageLabel", { name: title })}
                onClick={() => shell.openCapabilities({ tab: "plugins", id: plugin.name })}
              >
                {t("settings.features.detail.manageAction")}
              </Button>
            }
          />
        </>
      ) : disableNotice ? (
        <SettingsRow
          title={t(plugin.enabled ? "settings.features.detail.disable" : "settings.features.detail.enableOff")}
          description={
            plugin.enabled
              ? t("settings.features.detail.disableDescription")
              : notice.length ? t("settings.features.detail.noticeTitle") : t("settings.features.detail.enableDescription")
          }
          action={
            plugin.enabled ? (
              <Button
                variant="destructive"
                disabled={busy}
                aria-label={t("settings.features.detail.disableLabel", { name: title })}
                onClick={() => setConfirmingOff(true)}
              >
                {t("settings.features.detail.disableAction")}
              </Button>
            ) : (
              <Button
                disabled={busy}
                aria-label={t("settings.features.detail.enableLabel", { name: title })}
                onClick={() => void toggle(true)}
              >
                {t("settings.features.detail.enableAction")}
              </Button>
            )
          }
        >
          {notice.length ? (
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs leading-5 text-muted-foreground">
              {notice.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          ) : null}
          <Dialog open={confirmingOff} onOpenChange={setConfirmingOff}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("settings.features.detail.disableConfirmTitle", { name: title })}</DialogTitle>
                <DialogDescription>{disableNotice}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setConfirmingOff(false)}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirmingOff(false);
                    void toggle(false);
                  }}
                >
                  {t("settings.features.detail.disableAction")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </SettingsRow>
      ) : (
        <SettingsRow
          title={t("settings.features.detail.enable")}
          description={t(notice.length ? "settings.features.detail.noticeTitle" : modeOnly ? "settings.features.detail.enableModeDescription" : "settings.features.detail.enableDescription")}
          action={
            <Switch
              checked={plugin.enabled}
              disabled={busy}
              aria-label={t("settings.features.detail.enableLabel", { name: title })}
              onCheckedChange={(enabled) => void toggle(enabled)}
            />
          }
        >
          {notice.length ? (
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs leading-5 text-muted-foreground">
              {notice.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          ) : null}
        </SettingsRow>
      )}
    </SettingsGroup>
  );
  if (settings)
    return (
      // 独立页没有父页：显式给 null，压掉插件页可能从外层继承到的返回动作。
      <SettingsParentBack.Provider value={standalone ? null : back}>
        <SettingsPageLead.Provider value={lead}>
          <FeatureSlot host={shell.features} kind="settings" featureId={settings.feature.id} />
        </SettingsPageLead.Provider>
      </SettingsParentBack.Provider>
    );
  return (
    <SettingsPage
      title={title}
      description={description || undefined}
      titleSuffix={internal ? <InternalUserMark /> : undefined}
      back={!standalone}
      onBack={back}
      action={
        page ? (
          <Button
            variant="outline"
            aria-label={t("settings.features.openPageLabel", { name: title })}
            onClick={() => shell.openView(page.feature.id)}
          >
            {t("settings.features.openPage")}
          </Button>
        ) : undefined
      }
    >
      {lead}
      {trailing}
    </SettingsPage>
  );
}
