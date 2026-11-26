import { useStore } from "zustand";
import type { FeatureRow } from "@/stores/react/plugin-management";
import { useApplication } from "./useApplication";
import { useCoreMessages } from "./useCoreMessages";
import { pluginManagerErrorText } from "./plugin-manager-errors";

/**
 * 「功能与插件」一行的开关（docs/features/feature-pages.md）：详情页与一方功能关着时的功能页共用这一份。一方功能是功能开关（插件常驻，
 * 只停工作部分）；第三方插件是插件开关（两半一起停用），与「插件」Tab 上的开关改的是同一份。按下即生效，不另弹确认；失败时
 * 提示，显示的状态以宿主重读的列表为准。
 */
export function useFeatureSwitch(row: FeatureRow) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    manager = app.pluginManagement!,
    // 第三方插件的装卸与启停在插件管理里一次只做一件，做着别的时也不能点
    busy = useStore(manager.store, (state) =>
      row.kind === "feature" ? state.togglingFeatures.has(row.plugin.name) : state.operation !== null,
    );
  async function setEnabled(enabled: boolean) {
    if (row.kind === "plugin") {
      if (await manager.setEnabled(row.plugin.name, enabled)) return true;
      const error = manager.store.getState().error;
      if (error) app.foundation.notices.showNotice("error", pluginManagerErrorText(error, t));
      return false;
    }
    try {
      await manager.toggleFeature(row.plugin, enabled);
      return true;
    } catch {
      app.foundation.notices.showNotice("error", t("settings.features.saveFailed"));
      return false;
    }
  }
  return { busy, setEnabled };
}
