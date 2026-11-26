import { getEffectiveLocale, type AppLocale } from "@/i18n";
import type { MarketplaceCategory, Plugin } from "@/types/plugin";

type Translate = (key: string) => string;

const DOCUMENTS_PLUGIN_ID = "documents@builtin";

/**
 * 获取插件在当前语言环境下的展示名称。
 *
 * 解析优先级：
 * 1. 内置插件专用 i18n 翻译键（如 documents@builtin）；
 * 2. 插件元数据中对应当前生效语言的 `locales[locale].displayName`；
 * 3. 插件清单顶层的 `displayName`；
 * 4. 插件基础标识符 `name`。
 */
export function pluginDisplayName(
  plugin: Pick<Plugin, "id" | "name"> & Partial<Pick<Plugin, "displayName" | "locales">>,
  t?: Translate,
  targetLocale?: AppLocale,
): string {
  if (plugin.id === DOCUMENTS_PLUGIN_ID && t) {
    return t("builtInPlugins.documents.title");
  }

  const locale = targetLocale || getEffectiveLocale();
  const localized = plugin.locales?.[locale]?.displayName;
  if (localized && localized.trim()) {
    return localized;
  }

  if (plugin.displayName && plugin.displayName.trim()) {
    return plugin.displayName;
  }

  return plugin.name;
}

/**
 * 获取插件在当前语言环境下的展示简介。
 *
 * 解析优先级：
 * 1. 内置插件专用 i18n 翻译键（如 documents@builtin）；
 * 2. 插件元数据中对应当前生效语言的 `locales[locale].description`；
 * 3. 插件清单顶层的通用 `description`。
 */
export function pluginDisplayDescription(
  plugin: Pick<Plugin, "id" | "description"> & Partial<Pick<Plugin, "locales">>,
  t?: Translate,
  targetLocale?: AppLocale,
): string {
  if (plugin.id === DOCUMENTS_PLUGIN_ID && t) {
    return t("builtInPlugins.documents.description");
  }

  const locale = targetLocale || getEffectiveLocale();
  const localized = plugin.locales?.[locale]?.description;
  if (localized && localized.trim()) {
    return localized;
  }

  return plugin.description;
}

/**
 * 获取插件在当前语言环境下的标签列表。
 */
export function pluginDisplayTags(
  plugin: Pick<Plugin, "id"> & Partial<Pick<Plugin, "tags" | "locales">>,
  targetLocale?: AppLocale,
): string[] {
  const locale = targetLocale || getEffectiveLocale();
  const localizedTags = plugin.locales?.[locale]?.tags;
  if (localizedTags && localizedTags.length > 0) {
    return localizedTags;
  }
  return plugin.tags ?? [];
}

/**
 * 检查插件是否匹配用户的搜索关键词（支持中英双语与标签多维度匹配）。
 */
export function pluginMatchesSearch(
  plugin: Plugin,
  rawKeyword: string,
  t?: Translate,
): boolean {
  const keyword = rawKeyword.trim().toLowerCase();
  if (!keyword) return true;

  // 1. 匹配基础名称与 ID
  if (plugin.name.toLowerCase().includes(keyword) || plugin.id.toLowerCase().includes(keyword)) {
    return true;
  }

  // 2. 匹配当前展示名称与描述
  const currentDisplayName = pluginDisplayName(plugin, t).toLowerCase();
  const currentDescription = pluginDisplayDescription(plugin, t).toLowerCase();
  if (currentDisplayName.includes(keyword) || currentDescription.includes(keyword)) {
    return true;
  }

  // 3. 匹配作者
  if (plugin.author && plugin.author.toLowerCase().includes(keyword)) {
    return true;
  }

  // 4. 匹配顶层 description 与 tags
  if (plugin.description.toLowerCase().includes(keyword)) {
    return true;
  }
  if (plugin.tags?.some((tag) => tag.toLowerCase().includes(keyword))) {
    return true;
  }

  // 5. 匹配多语言字典中的所有语言字段（确保无论切到何种语言，搜中文或英文均能命中）
  if (plugin.locales) {
    for (const localeData of Object.values(plugin.locales)) {
      if (localeData.displayName?.toLowerCase().includes(keyword)) return true;
      if (localeData.description?.toLowerCase().includes(keyword)) return true;
      if (localeData.tags?.some((tag) => tag.toLowerCase().includes(keyword))) return true;
    }
  }

  return false;
}

/**
 * 获取分类在当前语言环境下的展示名称。
 *
 * 解析优先级：
 * 1. "all" 伪分类固定使用多语言文案；
 * 2. 分类数据自身 locales 字典中当前语言的名称（`category.locales[locale].name`）；
 * 3. 前端内置的标准分类翻译键（`settings.pluginSettings.marketplace.categories.<id>`）；
 * 4. 分类原始 `name` 字段；
 * 5. 最终降级为分类 `id`。
 */
export function categoryDisplayName(
  category: Pick<MarketplaceCategory, "id" | "name"> & Partial<Pick<MarketplaceCategory, "locales">>,
  t?: Translate,
  targetLocale?: AppLocale,
): string {
  if (category.id === "all" && t) {
    const allKey = "settings.pluginSettings.marketplace.allCategories";
    const translated = t(allKey);
    return translated && translated !== allKey ? translated : category.name;
  }

  const locale = targetLocale || getEffectiveLocale();
  const localized = category.locales?.[locale]?.name;
  if (localized && localized.trim()) {
    return localized;
  }

  if (t) {
    const key = `settings.pluginSettings.marketplace.categories.${category.id}`;
    const translated = t(key);
    if (translated && translated !== key) {
      return translated;
    }
  }

  return category.name || category.id;
}
