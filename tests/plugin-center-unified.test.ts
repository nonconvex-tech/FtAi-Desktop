import { describe, expect, it } from "vitest";
import { pluginDisplayName, pluginMatchesSearch } from "@/lib/plugin-presentation";
import type { MarketplacePlugin, Plugin } from "@/types/plugin";
import { compareVersions } from "@/services/plugin-marketplace.service";

describe("plugin-center-unified", () => {
  const mockInstalledPlugins: Plugin[] = [
    {
      id: "plugin-notion@builtin",
      name: "notion",
      displayName: "Notion 知识库",
      description: "Notion 文档与工作区同步",
      author: "FT Team",
      version: "1.0.0",
      enabled: true,
      sourceType: "builtin",
      status: "loaded",
      capabilities: {
        skills: { count: 2, names: ["read_page", "search_pages"] },
        mcpServers: { count: 1, names: ["notion-mcp"], enabled: [true] },
        apps: { count: 0, names: [] },
        hooks: { count: 0, names: [] },
      },
      skills: [],
    },
    {
      id: "plugin-gitlab@community",
      name: "gitlab",
      displayName: "GitLab 研发协作",
      description: "GitLab 代码仓库与 MR 自动化",
      author: "Community",
      version: "1.1.0",
      enabled: false,
      sourceType: "marketplace",
      status: "loaded",
      capabilities: {
        skills: { count: 1, names: ["gitlab_mr"] },
        mcpServers: { count: 0, names: [] },
        apps: { count: 0, names: [] },
        hooks: { count: 0, names: [] },
      },
      skills: [],
    },
  ];

  const mockMarketplacePlugins: MarketplacePlugin[] = [
    {
      id: "plugin-gitlab@community",
      name: "gitlab",
      displayName: "GitLab 研发协作",
      description: "GitLab 代码仓库与 MR 自动化",
      author: "Community",
      version: "1.2.0",
      category: "development",
      downloadType: "git",
      downloadUrl: "https://github.com/example/gitlab-plugin.git",
    },
    {
      id: "plugin-figma@design",
      name: "figma",
      displayName: "Figma 设计中心",
      description: "Figma 设计稿与标注提取",
      author: "Design Team",
      version: "2.0.0",
      category: "design",
      downloadType: "url",
      downloadUrl: "https://example.com/figma.zip",
    },
  ];

  it("已安装插件与市场插件双向检索：同一搜索词能同时过滤已安装列表与市场列表", () => {
    const keyword = "gitlab";
    const matchedInstalled = mockInstalledPlugins.filter((p) => pluginMatchesSearch(p, keyword));
    const matchedMarket = mockMarketplacePlugins.filter(
      (p) =>
        p.name.includes(keyword) ||
        (p.displayName && p.displayName.toLowerCase().includes(keyword)) ||
        (p.description && p.description.toLowerCase().includes(keyword)),
    );

    expect(matchedInstalled).toHaveLength(1);
    expect(matchedInstalled[0]?.name).toBe("gitlab");

    expect(matchedMarket).toHaveLength(1);
    expect(matchedMarket[0]?.name).toBe("gitlab");
  });

  it("市场插件未安装时只命中市场，不命中已安装列表", () => {
    const keyword = "figma";
    const matchedInstalled = mockInstalledPlugins.filter((p) => pluginMatchesSearch(p, keyword));
    const matchedMarket = mockMarketplacePlugins.filter(
      (p) =>
        p.name.includes(keyword) ||
        (p.displayName && p.displayName.toLowerCase().includes(keyword)) ||
        (p.description && p.description.toLowerCase().includes(keyword)),
    );

    expect(matchedInstalled).toHaveLength(0);
    expect(matchedMarket).toHaveLength(1);
    expect(matchedMarket[0]?.name).toBe("figma");
  });

  it("已安装插件与市场版本对比：正确识别可用更新（has_update）", () => {
    const gitlabInstalled = mockInstalledPlugins.find((p) => p.name === "gitlab");
    const gitlabMarket = mockMarketplacePlugins.find((p) => p.name === "gitlab");

    expect(gitlabInstalled).toBeDefined();
    expect(gitlabMarket).toBeDefined();

    if (gitlabInstalled && gitlabMarket) {
      const hasUpdate = compareVersions(gitlabMarket.version, gitlabInstalled.version) > 0;
      expect(hasUpdate).toBe(true);
    }
  });

  it("已安装插件在同一页面可以直接渲染卡片并提供启停和更新依据", () => {
    const installedMap = new Map<string, Plugin>();
    for (const plugin of mockInstalledPlugins) {
      installedMap.set(plugin.id, plugin);
      installedMap.set(plugin.name, plugin);
    }

    const statuses = mockMarketplacePlugins.map((marketPlugin) => {
      const installed = installedMap.get(marketPlugin.id) || installedMap.get(marketPlugin.name);
      if (!installed) return { id: marketPlugin.id, status: "not_installed" as const };
      if (compareVersions(marketPlugin.version, installed.version) > 0) {
        return { id: marketPlugin.id, status: "has_update" as const };
      }
      return { id: marketPlugin.id, status: "installed" as const };
    });

    expect(statuses).toEqual([
      { id: "plugin-gitlab@community", status: "has_update" },
      { id: "plugin-figma@design", status: "not_installed" },
    ]);
  });
});
