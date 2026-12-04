import { PluginManagerError } from "@/services/plugin-manager.service";
import type { useCoreMessages } from "./useCoreMessages";

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 插件管理的失败按错误码翻译成用户可读结论；其余给通用说明。 */
export function pluginManagerErrorText(error: unknown, t: Translate) {
  if (!(error instanceof PluginManagerError)) {
    return t("settings.pluginManager.errors.unknown");
  }
  const params = {
    detail: error.detail,
    rows: error.rows.join(", "),
    latest: error.latest ?? "",
  };
  if (error.code === "versionNotFound" && error.latest) {
    return t("settings.pluginManager.errors.versionNotFoundWithLatest", params);
  }
  if (error.code === "dependencyUnavailable" && error.detail) {
    return t("settings.pluginManager.errors.dependencyUnavailableWithPackage", params);
  }
  if (error.code === "releaseCooldown" && error.detail) {
    return t("settings.pluginManager.errors.releaseCooldownWithPackages", params);
  }
  if (error.code === "registryAuthRequired" && error.detail) {
    return t("settings.pluginManager.errors.registryAuthRequiredWithPackage", params);
  }
  return t(`settings.pluginManager.errors.${error.code}`, params);
}

/** 供错误弹窗「查看技术详情」折叠区展示与复制的诊断文本；没有额外技术细节时为 undefined。 */
export function pluginManagerErrorDetail(error: unknown): string | undefined {
  if (error instanceof PluginManagerError) {
    const raw = error.rawDetail?.trim();
    return raw || undefined;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return undefined;
}
