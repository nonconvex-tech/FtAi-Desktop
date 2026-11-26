import { useEffect, useState, type CSSProperties } from "react";
import { useStore } from "zustand";
import { IconAlertCircle, IconLoader2, IconRefresh } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { formatLocalStorageSize, storageRows, type StorageRow } from "@/lib/storage-usage";
import { PluginManagerError, type PluginStorage } from "@/services/plugin-manager.service";
import { coreSettingsAvailable } from "@/stores/react/settings-pages";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { localizedText } from "./FeatureDetail";
import { Button } from "../ui/Button";
import { Confirmation } from "../capabilities/common";

/** 一行的占比条：这一项占总计的比例。 */
function Meter({ ratio, label }: { ratio: number; label: string }) {
  return (
    <div
      className="settings-meter"
      style={
        {
          "--settings-meter-value": `${ratio * 100}%`,
          "--settings-meter-color": "var(--primary)",
        } as CSSProperties
      }
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(ratio * 100)}
      aria-label={label}
    >
      <span className="settings-meter-fill" />
    </div>
  );
}

/**
 * 设置页「存储空间」：FtAi 各类数据在本机的占用（docs/features/storage-usage.md）。只读，例外是已卸载插件留下的数据可以在这里删；
 * 内置浏览器那一行带去清理的入口，用户装的插件那一行带去它详情的入口。
 */
export function StorageSettings() {
  const app = useApplication(),
    controller = app.storageSettings!,
    state = useStore(controller.store),
    shell = useShell(),
    messages = useCoreMessages(),
    { t } = messages;
  useEffect(() => {
    void controller.refresh();
  }, [controller]);
  const locale = messages.locale(),
    size = (bytes: number) => formatLocalStorageSize(bytes, locale);
  // 插件的名称：装着的取包里的，已卸载的取插件市场里的，都没有时用包名
  const pluginTitle = (plugin: PluginStorage) => {
    const listing = state.market?.plugins.find((item) => item.package === plugin.name);
    return (
      (plugin.title && localizedText(plugin.title, locale)) ||
      (listing && (locale.toLowerCase().startsWith("zh") ? listing.name["zh-CN"] : listing.name["en-US"])) ||
      plugin.name
    );
  };
  const { total, rows } = storageRows(
    state.usage ?? [],
    (plugin) => {
      const feature = state.features.find((item) => item.name === plugin);
      return feature ? localizedText(feature.title, locale) : undefined;
    },
    state.plugins,
    pluginTitle,
  );
  const browserPage = coreSettingsAvailable(app, "browserData"),
    [confirm, setConfirm] = useState<{ name: string; title: string; bytes: number } | null>(null),
    notices = app.foundation.notices;
  const refresh = () => {
    void controller.refresh();
  };
  const row = (item: StorageRow) => {
    const title = item.kind === "core" ? t(`settings.storage.categories.${item.id}.title`) : item.title;
    const ratio = total > 0 ? item.bytes / total : 0;
    const key = item.kind === "core" ? item.id : item.kind === "feature" ? item.plugin : item.name;
    const description =
      item.kind === "core"
        ? t(`settings.storage.categories.${item.id}.description`)
        : item.kind === "plugin" && item.uninstalled
          ? t("settings.storage.plugins.leftover")
          : undefined;
    // 每行至多一个入口，排在数值之前，数值一列始终在最右才对得齐
    const entry =
      item.kind === "core" && item.id === "browser" && browserPage ? (
        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-2 px-3" onClick={() => shell.openSettings("browserData")}>
          {t("settings.storage.manageBrowser")}
        </Button>
      ) : item.kind === "plugin" && item.uninstalled ? (
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 gap-2 px-3"
          disabled={state.removing !== null}
          aria-label={t("settings.storage.plugins.removeLabel", { name: title })}
          onClick={() => setConfirm({ name: item.name, title, bytes: item.bytes })}
        >
          {state.removing === item.name && <IconLoader2 className="size-4 animate-spin" />}
          {t("settings.storage.plugins.remove")}
        </Button>
      ) : item.kind === "plugin" ? (
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 gap-2 px-3"
          aria-label={t("settings.storage.plugins.manageLabel", { name: title })}
          onClick={() => shell.openCapabilities({ tab: "plugins", id: item.name })}
        >
          {t("settings.storage.plugins.manage")}
        </Button>
      ) : null;
    return (
      <SettingsRow
        key={`${item.kind}:${key}`}
        title={title}
        {...(description === undefined ? {} : { description })}
        titleSuffix={
          item.kind === "plugin" && item.uninstalled ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              {t("settings.storage.plugins.uninstalled")}
            </span>
          ) : undefined
        }
        action={
          <>
            {entry}
            <span className="text-sm font-medium tabular-nums">{size(item.bytes)}</span>
          </>
        }
        content={<Meter ratio={ratio} label={t("settings.storage.share", { name: title })} />}
      />
    );
  };
  const removeLeftover = async (item: { name: string; title: string }) => {
    try {
      await controller.removePluginData(item.name);
      notices.showNotice("success", t("settings.storage.plugins.removed", { name: item.title }));
    } catch (error) {
      notices.showNotice(
        "error",
        t(
          error instanceof PluginManagerError && error.code === "filesInUse"
            ? "settings.storage.plugins.filesInUse"
            : "settings.storage.plugins.removeFailed",
          { name: item.title },
        ),
      );
    }
  };
  return (
    <SettingsPage
      title={t("settings.storage.title")}
      description={t("settings.storage.description")}
      action={
        <Button variant="ghost" size="sm" disabled={state.loading} onClick={refresh}>
          <IconRefresh className={`size-4 ${state.loading ? "animate-spin" : ""}`} />
          {t("settings.storage.refresh")}
        </Button>
      }
    >
      <SettingsGroup title={t("settings.storage.groupTitle")}>
        {/* 没有数据时的加载态优先，其次错误，最后数据；刷新时有数据就原地保留 */}
        {state.loading && !state.usage ? (
          <div role="status" className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground">
            <IconLoader2 className="size-4 animate-spin" />
            {t("settings.storage.loading")}
          </div>
        ) : state.failed ? (
          <div className="flex min-h-24 flex-col items-center justify-center gap-3 px-4 py-6 text-center">
            <IconAlertCircle className="size-5 text-muted-foreground" />
            <p role="alert" className="text-sm text-muted-foreground">
              {t("settings.storage.failed")}
            </p>
            <Button variant="outline" size="sm" className="h-8 gap-2 px-3" onClick={refresh}>
              <IconRefresh className="size-4" />
              {t("settings.storage.retry")}
            </Button>
          </div>
        ) : state.usage ? (
          <>
            <SettingsRow
              title={t("settings.storage.total")}
              action={<span className="text-sm font-semibold tabular-nums">{size(total)}</span>}
            />
            {rows.map(row)}
          </>
        ) : null}
      </SettingsGroup>
      {confirm && (
        <Confirmation
          title={t("settings.storage.plugins.confirm.title", { name: confirm.title })}
          description={t("settings.storage.plugins.confirm.description", { size: size(confirm.bytes) })}
          action={t("settings.storage.plugins.confirm.action")}
          destructive
          onClose={() => setConfirm(null)}
          onConfirm={() => {
            const item = confirm;
            setConfirm(null);
            void removeLeftover(item);
          }}
        />
      )}
    </SettingsPage>
  );
}
