import { PluginManagerError } from "@/services/plugin-manager.service";
import type { useCoreMessages } from "./useCoreMessages";

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 插件管理的失败按错误码翻译；其余给通用说明。 */
export function pluginManagerErrorText(error: unknown, t: Translate) {
  return error instanceof PluginManagerError
    ? t(`settings.pluginManager.errors.${error.code}`, {
        detail: error.detail,
        rows: error.rows.join(", "),
      })
    : t("settings.pluginManager.errors.unknown");
}
