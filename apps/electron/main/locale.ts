import { app } from "electron";
import { getPreferencesStore } from "./ipc/preferences.ipc";

/** 主进程自己显示的文字用哪种语言：应用里选的，跟随系统时取系统的：规则同界面（packages/client/app/src/client/i18n/locale.ts）。 */
export function preferredLocale(): "zh-CN" | "en-US" {
  let preference: unknown;
  try {
    preference = getPreferencesStore().get("settings:locale", undefined);
  } catch {
    // 偏好读不了时跟随系统
  }
  if (preference === "zh-CN" || preference === "en-US") return preference;
  return app.getPreferredSystemLanguages().some((language) => language.toLowerCase().startsWith("zh")) ? "zh-CN" : "en-US";
}
