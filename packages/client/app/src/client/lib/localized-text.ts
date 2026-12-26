import { getEffectiveLocale, type AppLocale } from "@/i18n";
import type { LocalizedText } from "@/types";

/** 宿主与会话日志里的中英两份文字；日志可能由别的版本写下，按结构认。 */
export function isLocalizedText(value: unknown): value is LocalizedText {
  const text = value as Partial<Record<keyof LocalizedText, unknown>> | null;
  return typeof text === "object" && text !== null && typeof text.en === "string" && typeof text.zh === "string";
}

/** 按界面语言取一份；本来就只有一份的原样返回。 */
export function localizedTextOf(text: string | LocalizedText, locale: AppLocale = getEffectiveLocale()): string {
  if (typeof text === "string") return text;
  return locale === "zh-CN" ? text.zh : text.en;
}
