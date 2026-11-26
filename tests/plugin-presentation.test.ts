import { describe, expect, it } from "vitest";
import {
  categoryDisplayName,
  pluginDisplayDescription,
  pluginDisplayName,
  pluginDisplayTags,
  pluginMatchesSearch,
} from "@/lib/plugin-presentation.ts";
import type { MarketplaceCategory, Plugin } from "@/types/plugin.ts";

const messages: Record<string, string> = {
  "builtInPlugins.documents.title": "文档",
  "builtInPlugins.documents.description": "使用内置 Rust 工具操作文档",
  "settings.pluginSettings.marketplace.allCategories": "全部",
  "settings.pluginSettings.marketplace.categories.all": "全部",
  "settings.pluginSettings.marketplace.categories.productivity": "效率办公",
  "settings.pluginSettings.marketplace.categories.development": "研发协作",
  "settings.pluginSettings.marketplace.categories.database": "数据库",
};
const t = (key: string) => messages[key] ?? key;

describe("plugin-presentation", () => {
  it("内置 Documents 插件使用本地化名称与简介", () => {
    const plugin = {
      id: "documents@builtin",
      name: "Documents",
      description: "Built-in documents",
    };

    expect(pluginDisplayName(plugin, t)).toBe("文档");
    expect(pluginDisplayDescription(plugin, t)).toBe("使用内置 Rust 工具操作文档");
  });

  it("插件包含 locales 时优先匹配当前生效语言", () => {
    const plugin = {
      id: "notion@market",
      name: "notion",
      displayName: "Notion",
      description: "Notion workspace integration",
      locales: {
        "zh-CN": {
          displayName: "Notion 知识库",
          description: "Notion 知识库与文档集成",
          tags: ["知识库", "笔记"],
        },
        "en-US": {
          displayName: "Notion Workspace",
          description: "Notion workspace integration",
          tags: ["docs", "notes"],
        },
      },
    };

    expect(pluginDisplayName(plugin, t, "zh-CN")).toBe("Notion 知识库");
    expect(pluginDisplayDescription(plugin, t, "zh-CN")).toBe("Notion 知识库与文档集成");
    expect(pluginDisplayTags(plugin, "zh-CN")).toEqual(["知识库", "笔记"]);

    expect(pluginDisplayName(plugin, t, "en-US")).toBe("Notion Workspace");
    expect(pluginDisplayDescription(plugin, t, "en-US")).toBe("Notion workspace integration");
    expect(pluginDisplayTags(plugin, "en-US")).toEqual(["docs", "notes"]);
  });

  it("无当前语言 locales 时优雅回退至 displayName 或通用 description", () => {
    const plugin = {
      id: "custom@local",
      name: "custom-tool",
      displayName: "Custom Tool",
      description: "A custom tool without locales",
      tags: ["tool"],
    };

    expect(pluginDisplayName(plugin, t, "zh-CN")).toBe("Custom Tool");
    expect(pluginDisplayDescription(plugin, t, "zh-CN")).toBe("A custom tool without locales");
    expect(pluginDisplayTags(plugin, "zh-CN")).toEqual(["tool"]);
  });

  it("pluginMatchesSearch 支持多语言名称、描述与标签双向模糊检索", () => {
    const samplePlugin: Plugin = {
      id: "google-drive@market",
      name: "google-drive",
      displayName: "Google Drive",
      version: "1.0.0",
      description: "Google Drive cloud files integration",
      author: "Google",
      enabled: true,
      status: "ready",
      sourceType: "marketplace",
      capabilities: {
        skills: { count: 1, names: ["google-drive-sync"] },
        mcpServers: { count: 1, names: ["google-drive"] },
        apps: { count: 0, names: [] },
        hooks: { count: 0, names: [] },
      },
      skills: [],
      tags: ["cloud", "storage"],
      locales: {
        "zh-CN": {
          displayName: "Google Drive 云端网盘",
          description: "Google Drive 云盘与在线文档集成",
          tags: ["网盘", "文档", "表格"],
        },
      },
    };

    // 中文关键词搜索
    expect(pluginMatchesSearch(samplePlugin, "网盘", t)).toBe(true);
    expect(pluginMatchesSearch(samplePlugin, "云端", t)).toBe(true);
    expect(pluginMatchesSearch(samplePlugin, "表格", t)).toBe(true);

    // 英文关键词搜索
    expect(pluginMatchesSearch(samplePlugin, "drive", t)).toBe(true);
    expect(pluginMatchesSearch(samplePlugin, "cloud", t)).toBe(true);
    expect(pluginMatchesSearch(samplePlugin, "google", t)).toBe(true);

    // 不匹配
    expect(pluginMatchesSearch(samplePlugin, "notion", t)).toBe(false);
  });

  it("categoryDisplayName 支持标准分类 i18n 与自定义 locales 回退", () => {
    // 1. 全部标签
    expect(categoryDisplayName({ id: "all", name: "All" }, t)).toBe("全部");

    // 2. 匹配内置常见分类 i18n 键
    expect(categoryDisplayName({ id: "productivity", name: "productivity" }, t)).toBe("效率办公");
    expect(categoryDisplayName({ id: "development", name: "development" }, t)).toBe("研发协作");
    expect(categoryDisplayName({ id: "database", name: "database" }, t)).toBe("数据库");

    // 3. 优先使用自身 locales 字典
    const customCategory: MarketplaceCategory = {
      id: "custom-cat",
      name: "Custom Category",
      locales: {
        "zh-CN": { name: "自定义分类" },
        "en-US": { name: "Custom Category" },
      },
    };
    expect(categoryDisplayName(customCategory, t, "zh-CN")).toBe("自定义分类");
    expect(categoryDisplayName(customCategory, t, "en-US")).toBe("Custom Category");

    // 4. 无翻译时使用 name
    expect(categoryDisplayName({ id: "unknown-cat", name: "未知分类" }, t)).toBe("未知分类");
  });
});
