import type { ComponentType } from "react";
type Component = ComponentType<{ className?: string }>;
import {
  IconActivity,
  IconApps,
  IconBolt,
  IconBook,
  IconBox,
  IconBrain,
  IconCloudUpload,
  IconCode,
  IconComponents,
  IconCpu,
  IconDatabase,
  IconFlask,
  IconGitBranch,
  IconGitPullRequest,
  IconLayoutGrid,
  IconMessages,
  IconPalette,
  IconPaperclip,
  IconPuzzle,
  IconRocket,
  IconShieldLock,
  IconTerminal2,
  IconTools,
  IconWand,
  IconWorldSearch,
} from "@tabler/icons-react";

/**
 * 按照插件分类映射专属 Tabler 图标
 */
export const CATEGORY_TABLER_ICONS: Record<string, Component> = {
  productivity: IconLayoutGrid,
  development: IconCode,
  database: IconDatabase,
  design: IconPalette,
  testing: IconFlask,
  monitoring: IconActivity,
  security: IconShieldLock,
  "ai-search": IconBrain,
  ai: IconBrain,
  deployment: IconCloudUpload,
};

/**
 * 缺省兜底的圆润 Tabler 图标池
 */
export const FALLBACK_TABLER_ICONS: readonly Component[] = [
  IconPuzzle,
  IconApps,
  IconComponents,
  IconBox,
  IconWand,
  IconRocket,
  IconCpu,
  IconBolt,
  IconTerminal2,
  IconTools,
  IconPaperclip,
];

/**
 * 语义化关键词探测（匹配特定命名时映射最贴切的图标）
 */
export function detectSemanticIconByKeyword(name: string): Component | null {
  const lower = (name || "").toLowerCase();
  if (
    lower.includes("review") ||
    lower.includes("diff") ||
    lower.includes("pr")
  )
    return IconGitPullRequest;
  if (
    lower.includes("git") ||
    lower.includes("github") ||
    lower.includes("gitlab")
  )
    return IconGitBranch;
  if (lower.includes("docker") || lower.includes("container")) return IconBox;
  if (
    lower.includes("doc") ||
    lower.includes("context7") ||
    lower.includes("book") ||
    lower.includes("guide")
  )
    return IconBook;
  if (
    lower.includes("search") ||
    lower.includes("tavily") ||
    lower.includes("exa") ||
    lower.includes("google")
  )
    return IconWorldSearch;
  if (
    lower.includes("database") ||
    lower.includes("sql") ||
    lower.includes("postgres") ||
    lower.includes("redis") ||
    lower.includes("mongo")
  )
    return IconDatabase;
  if (
    lower.includes("design") ||
    lower.includes("ui") ||
    lower.includes("figma") ||
    lower.includes("frontend") ||
    lower.includes("theme") ||
    lower.includes("style")
  )
    return IconPalette;
  if (
    lower.includes("test") ||
    lower.includes("playwright") ||
    lower.includes("jest") ||
    lower.includes("vitest")
  )
    return IconFlask;
  if (
    lower.includes("chat") ||
    lower.includes("slack") ||
    lower.includes("message") ||
    lower.includes("discord")
  )
    return IconMessages;
  if (
    lower.includes("cli") ||
    lower.includes("terminal") ||
    lower.includes("shell") ||
    lower.includes("bash") ||
    lower.includes("sh")
  )
    return IconTerminal2;
  if (lower.includes("superpower") || lower.includes("bolt")) return IconBolt;
  if (lower.includes("paperclip") || lower.includes("attach"))
    return IconPaperclip;
  if (
    lower.includes("ai") ||
    lower.includes("llm") ||
    lower.includes("gpt") ||
    lower.includes("claude") ||
    lower.includes("model")
  )
    return IconBrain;
  if (
    lower.includes("security") ||
    lower.includes("auth") ||
    lower.includes("key") ||
    lower.includes("token")
  )
    return IconShieldLock;
  if (
    lower.includes("tool") ||
    lower.includes("util") ||
    lower.includes("helper")
  )
    return IconTools;
  if (
    lower.includes("cloud") ||
    lower.includes("deploy") ||
    lower.includes("aws") ||
    lower.includes("server")
  )
    return IconCloudUpload;
  if (
    lower.includes("code") ||
    lower.includes("lang") ||
    lower.includes("ts") ||
    lower.includes("js") ||
    lower.includes("python")
  )
    return IconCode;
  return null;
}

/**
 * 计算插件默认回退的 Tabler 图标组件
 */
export function resolvePluginFallbackIcon(
  key: string,
  category?: string,
): Component {
  const keywordMatch = detectSemanticIconByKeyword(key);
  if (keywordMatch) return keywordMatch;

  const normalizedCat = (category || "").toLowerCase().trim();
  if (normalizedCat && CATEGORY_TABLER_ICONS[normalizedCat]) {
    return CATEGORY_TABLER_ICONS[normalizedCat];
  }

  let hash = 0;
  for (const character of key || "") {
    hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  }
  return FALLBACK_TABLER_ICONS[hash % FALLBACK_TABLER_ICONS.length];
}

/**
 * 规整化插件可用图标（只放行 safe HTTPS 或 data URI）
 */
export function resolveSafePluginIcon(rawIcon?: string): string | undefined {
  if (typeof rawIcon !== "string") return undefined;
  const trimmed = rawIcon.trim();
  return trimmed.startsWith("data:image/") || trimmed.startsWith("https://")
    ? trimmed
    : undefined;
}
