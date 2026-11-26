import { describe, expect, it } from "vitest";
import {
  CATEGORY_TABLER_ICONS,
  detectSemanticIconByKeyword,
  FALLBACK_TABLER_ICONS,
  resolvePluginFallbackIcon,
  resolveSafePluginIcon,
} from "@/components/react/capabilities/plugin-glyph";
import {
  IconActivity,
  IconBolt,
  IconBook,
  IconBox,
  IconBrain,
  IconCloudUpload,
  IconCode,
  IconDatabase,
  IconFlask,
  IconGitBranch,
  IconGitPullRequest,
  IconLayoutGrid,
  IconMessages,
  IconPalette,
  IconShieldLock,
  IconTerminal2,
  IconWorldSearch,
} from "@tabler/icons-react";

describe("plugin-glyph helper logic", () => {
  describe("detectSemanticIconByKeyword", () => {
    it("匹配代码审查与 git 关键词", () => {
      expect(detectSemanticIconByKeyword("code-review")).toBe(IconGitPullRequest);
      expect(detectSemanticIconByKeyword("git-helper")).toBe(IconGitBranch);
    });

    it("匹配容器与部署关键词", () => {
      expect(detectSemanticIconByKeyword("docker-ops")).toBe(IconBox);
    });

    it("匹配文档与检索关键词", () => {
      expect(detectSemanticIconByKeyword("context7-docs")).toBe(IconBook);
      expect(detectSemanticIconByKeyword("tavily-search")).toBe(IconWorldSearch);
    });

    it("匹配数据库与设计关键词", () => {
      expect(detectSemanticIconByKeyword("postgres-db")).toBe(IconDatabase);
      expect(detectSemanticIconByKeyword("frontend-design")).toBe(IconPalette);
    });

    it("匹配测试与聊天关键词", () => {
      expect(detectSemanticIconByKeyword("playwright-e2e")).toBe(IconFlask);
      expect(detectSemanticIconByKeyword("slack-notifications")).toBe(IconMessages);
    });

    it("匹配终端与 Superpowers", () => {
      expect(detectSemanticIconByKeyword("terminal-runner")).toBe(IconTerminal2);
      expect(detectSemanticIconByKeyword("superpowers")).toBe(IconBolt);
    });

    it("匹配模型与安全关键词", () => {
      expect(detectSemanticIconByKeyword("llm-router")).toBe(IconBrain);
      expect(detectSemanticIconByKeyword("auth-guard")).toBe(IconShieldLock);
    });

    it("未命中关键词时返回 null", () => {
      expect(detectSemanticIconByKeyword("unknown-random-addon")).toBeNull();
    });
  });

  describe("resolvePluginFallbackIcon", () => {
    it("优先使用关键词探测", () => {
      expect(resolvePluginFallbackIcon("code-review", "productivity")).toBe(IconGitPullRequest);
    });

    it("无关键词时使用官方分类映射", () => {
      expect(resolvePluginFallbackIcon("custom-app-1", "productivity")).toBe(IconLayoutGrid);
      expect(resolvePluginFallbackIcon("custom-app-2", "development")).toBe(IconCode);
      expect(resolvePluginFallbackIcon("custom-app-3", "database")).toBe(IconDatabase);
      expect(resolvePluginFallbackIcon("custom-app-4", "design")).toBe(IconPalette);
      expect(resolvePluginFallbackIcon("custom-app-5", "testing")).toBe(IconFlask);
      expect(resolvePluginFallbackIcon("custom-app-6", "monitoring")).toBe(IconActivity);
      expect(resolvePluginFallbackIcon("custom-app-7", "security")).toBe(IconShieldLock);
      expect(resolvePluginFallbackIcon("custom-app-8", "ai-search")).toBe(IconBrain);
      expect(resolvePluginFallbackIcon("custom-app-9", "deployment")).toBe(IconCloudUpload);
    });

    it("无分类与关键词时从圆润 Tabler 图标池哈希兜底", () => {
      const icon = resolvePluginFallbackIcon("arbitrary-identifier");
      expect(FALLBACK_TABLER_ICONS).toContain(icon);
    });
  });

  describe("resolveSafePluginIcon", () => {
    it("放行 https 与 data URI 图标", () => {
      expect(resolveSafePluginIcon("https://example.com/icon.svg")).toBe("https://example.com/icon.svg");
      expect(resolveSafePluginIcon("data:image/svg+xml;base64,...")).toBe("data:image/svg+xml;base64,...");
    });

    it("拒绝 http 明文或非法格式", () => {
      expect(resolveSafePluginIcon("http://insecure.com/icon.svg")).toBeUndefined();
      expect(resolveSafePluginIcon("file:///local.svg")).toBeUndefined();
      expect(resolveSafePluginIcon("")).toBeUndefined();
      expect(resolveSafePluginIcon(undefined)).toBeUndefined();
    });
  });
});
