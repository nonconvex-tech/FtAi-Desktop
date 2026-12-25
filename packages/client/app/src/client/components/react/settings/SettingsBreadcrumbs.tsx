import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useManagedAccountQuota } from "@/composables/react/useManagedAccountQuota";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import { parseNewProviderDetail } from "@/lib/provider-presets";
import { isSubscriptionDetail, subscriptionDetail, useSubscriptionProviders } from "@/lib/subscription-providers";
import { resolveDataSourceDisplay } from "@/services/data-sources.service";
import { COMPUTER_USE_SETTINGS_ID } from "@/stores/react/settings-pages";
import { Crumb } from "../ui/Crumb";
import { ToolbarPath } from "../ui/Toolbar";
import { ACCOUNT_DETAILS } from "./AccountSettings";
import { localizedText, useFeaturePlugin } from "./FeatureDetail";
import { PERSONALIZATION_DETAILS } from "./PersonalizationSettings";

function Separator() {
  return (
    <span aria-hidden className="shrink-0 text-tertiary">
      /
    </span>
  );
}

/** 顶栏只描述当前设置位置；返回父页与页内返回共用同一个详情状态。`parent` 是插件设置页挂的父页，它不走详情状态。 */
export function SettingsBreadcrumbs({ label, parent }: { label: string; parent?: { id: string; label: string } | undefined }) {
  const app = useApplication(),
    shell = useShell(),
    { page, detail: opened } = useStore(shell.store, (place) => place.settings) ?? { page: "", detail: null },
    messages = useCoreMessages(),
    managedSettings = useManagedModelExtension()?.settings,
    managedQuota = useManagedAccountQuota(),
    subscriptions = useSubscriptionProviders(),
    { t } = messages;
  // 插件列表与数据源都是异步读到的：订阅它们，晚到时末段标签才会补上。
  const featurePlugin = useFeaturePlugin(
    page === "features" ? (opened ?? undefined) : undefined,
  );
  useStore(app.composer.store, (composer) => composer.sources);
  /** 子视图的名字；认不出的不显示，不把它说成别的页面。 */
  function detailLabel(id: string, detail: string): string | null {
    switch (id) {
      case "account":
        return detail === ACCOUNT_DETAILS.records
          ? (managedQuota?.recordsTitle() ?? t("settings.usageRecords.title"))
          : null;
      case "general":
        return detail === "licenses" ? t("settings.licenses.title") : null;
      case "personalization":
        return detail === PERSONALIZATION_DETAILS.instructions
          ? t("settings.personalization.instructions.title")
          : detail === PERSONALIZATION_DETAILS.memories
            ? t("settings.personalization.memory.page.title")
            : null;
      case "models":
        if (parseNewProviderDetail(detail) !== undefined) return t("settings.newProvider");
        if (managedSettings?.detailIds.includes(detail)) return managedSettings.detailTitle();
        if (isSubscriptionDetail(detail)) return subscriptions.find((item) => subscriptionDetail(item.provider) === detail)?.detailTitle() ?? null;
        return t("settings.editProvider");
      case "browserData":
        return detail === "history"
          ? t("settings.browserData.history.title")
          : detail === "permissions"
            ? t("settings.browserData.sitePermissions.label")
            : detail === "chrome"
              ? t("settings.browserExtension.chrome")
              : null;
      // 有电脑操控页时 Chrome 扩展在那一页最下面，「管理」进的详情同样记 `chrome`
      case COMPUTER_USE_SETTINGS_ID:
        return detail === "chrome" ? t("settings.browserExtension.chrome") : null;
      case "features":
        return featurePlugin ? localizedText(featurePlugin.title, messages.locale()) : null;
      case "dataSources": {
        const source = app.dataSourcesSettings
          ?.sources()
          .find((source) => source.id === detail);
        return source
          ? resolveDataSourceDisplay(source.locales, source.id, messages.locale())
              .name
          : null;
      }
      default:
        return null;
    }
  }
  const detail = opened ? detailLabel(page, opened) : null;
  return (
    // 整条路径在标题栏拖拽区内：可选中文字、不拖动窗口。
    <ToolbarPath className="text-selectable window-no-drag">
      <span className="shrink-0">{t("settings.title")}</span>
      <Separator />
      {parent && (
        <>
          <Crumb onClick={() => shell.openSettings(parent.id)}>{parent.label}</Crumb>
          <Separator />
        </>
      )}
      {detail ? (
        <Crumb onClick={() => shell.setSettingsDetail(null)}>{label}</Crumb>
      ) : (
        <span className="min-w-0 truncate text-muted-foreground">{label}</span>
      )}
      {detail && (
        <>
          <Separator />
          <span className="min-w-0 truncate text-muted-foreground">
            {detail}
          </span>
        </>
      )}
    </ToolbarPath>
  );
}
