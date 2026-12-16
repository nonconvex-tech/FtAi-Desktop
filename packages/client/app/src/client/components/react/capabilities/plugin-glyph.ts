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
 * 名字关键词到图标：按行顺序取第一个命中的。只按整词匹配（名字按非字母数字切词），
 * 所以 `sh` 不会命中 publish、`ai` 不会命中 ftai。
 */
const KEYWORD_ICONS: readonly (readonly [Component, readonly string[]])[] = [
  [IconGitPullRequest, ["review", "diff", "pr"]],
  [IconGitBranch, ["git", "github", "gitlab"]],
  [IconBox, ["docker", "container"]],
  [IconBook, ["doc", "docs", "context7", "book", "guide"]],
  [IconWorldSearch, ["search", "tavily", "exa", "google"]],
  [IconDatabase, ["database", "sql", "postgres", "redis", "mongo"]],
  [IconPalette, ["design", "ui", "figma", "frontend", "theme", "style"]],
  [IconFlask, ["test", "testing", "playwright", "jest", "vitest"]],
  [IconMessages, ["chat", "slack", "message", "discord"]],
  [IconTerminal2, ["cli", "terminal", "shell", "bash", "sh"]],
  [IconBolt, ["superpower", "bolt"]],
  [IconPaperclip, ["paperclip", "attach"]],
  [IconBrain, ["ai", "llm", "gpt", "claude", "model"]],
  [IconShieldLock, ["security", "auth", "key", "token"]],
  [IconTools, ["tool", "tools", "util", "utils", "helper"]],
  [IconCloudUpload, ["cloud", "deploy", "aws", "server"]],
  [IconCode, ["code", "lang", "ts", "js", "python"]],
];

/** 按名字里的整词猜图标；没有命中返回 null。 */
export function detectSemanticIconByKeyword(name: string): Component | null {
  const words = new Set((name || "").toLowerCase().split(/[^a-z0-9]+/));
  return KEYWORD_ICONS.find(([, keywords]) => keywords.some((word) => words.has(word)))?.[0] ?? null;
}

/** 无图插件的回退图标：市场给的分类优先，其次按名字整词猜，最后按名字哈希在图标池里取一个。 */
export function resolvePluginFallbackIcon(
  key: string,
  category?: string,
): Component {
  const categoryKey = (category || "").toLowerCase().trim();
  // 分类来自市场，须只认自有键，避免 constructor 等原型属性被当成组件
  if (Object.prototype.hasOwnProperty.call(CATEGORY_TABLER_ICONS, categoryKey)) return CATEGORY_TABLER_ICONS[categoryKey];
  const keywordIcon = detectSemanticIconByKeyword(key);
  if (keywordIcon) return keywordIcon;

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
