import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import { parseNewProviderDetail } from "@/lib/provider-presets";
import { resolveDataSourceDisplay } from "@/services/data-sources.service";
import { COMPUTER_USE_SETTINGS_ID } from "@/stores/react/settings-pages";
import { localizedText } from "./FeatureDetail";
import { PERSONALIZATION_DETAILS } from "./PersonalizationSettings";

/** 顶栏只描述当前设置位置；返回父页与页内返回共用同一个详情状态。`parent` 是插件设置页挂的父页，它不走详情状态。 */
export function SettingsBreadcrumbs({ label, parent }: { label: string; parent?: { id: string; label: string } | undefined }) {
  const app = useApplication(),
    shell = useShell(),
    state = useStore(shell.store),
    messages = useCoreMessages(),
    managedSettings = useManagedModelExtension()?.settings,
    { t } = messages;
  /** 子视图的名字；认不出的不显示，不把它说成别的页面。 */
  function detailLabel(id: string, detail: string): string | null {
    switch (id) {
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
      case "features": {
        const plugin = app.pluginManagement?.store
          .getState()
          .features.find((plugin) => plugin.name === detail);
        return plugin ? localizedText(plugin.title, messages.locale()) : null;
      }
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
  const detail = state.settingsDetail
    ? detailLabel(state.settingsId, state.settingsDetail)
    : null;
  return (
    // 整条路径在标题栏拖拽区内：可选中文字、不拖动窗口。
    <div className="page-toolbar-path text-selectable window-no-drag">
      <span className="shrink-0">{t("settings.title")}</span>
      <span aria-hidden className="shrink-0 text-muted-foreground/30">
        /
      </span>
      {parent && (
        <>
          <button
            type="button"
            className="soft-ring min-w-0 truncate rounded-md text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
            onClick={() => shell.openSettings(parent.id)}
          >
            {parent.label}
          </button>
          <span aria-hidden className="shrink-0 text-muted-foreground/30">
            /
          </span>
        </>
      )}
      {detail ? (
        <button
          type="button"
          className="soft-ring min-w-0 truncate rounded-md text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
          onClick={() => shell.setSettingsDetail(null)}
        >
          {label}
        </button>
      ) : (
        <span className="min-w-0 truncate text-muted-foreground">{label}</span>
      )}
      {detail && (
        <>
          <span aria-hidden className="shrink-0 text-muted-foreground/30">
            /
          </span>
          <span className="min-w-0 truncate text-muted-foreground">
            {detail}
          </span>
        </>
      )}
    </div>
  );
}
