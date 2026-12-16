import { PluginManagerError } from "@/services/plugin-manager.service";
import type { useCoreMessages } from "./useCoreMessages";

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 这些错误码带有对应字段时，换用说明更具体的文案键；否则走与错误码同名的通用键。 */
const DETAILED_ERRORS: Partial<Record<PluginManagerError["code"], { field: "latest" | "detail"; key: string }>> = {
  versionNotFound: { field: "latest", key: "versionNotFoundWithLatest" },
  dependencyUnavailable: { field: "detail", key: "dependencyUnavailableWithPackage" },
  releaseCooldown: { field: "detail", key: "releaseCooldownWithPackages" },
  registryAuthRequired: { field: "detail", key: "registryAuthRequiredWithPackage" },
};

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
  const detailedKey = DETAILED_ERRORS[error.code];
  if (detailedKey && error[detailedKey.field]) {
    return t(`settings.pluginManager.errors.${detailedKey.key}`, params);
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
