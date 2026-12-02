import { describe, expect, it } from "vitest";
import {
  detectSemanticIconByKeyword,
  FALLBACK_TABLER_ICONS,
  resolvePluginFallbackIcon,
  resolveSafePluginIcon,
} from "@/components/react/capabilities/plugin-glyph";

describe("plugin-glyph helper logic", () => {
  describe("detectSemanticIconByKeyword", () => {
    it("未命中关键词时返回 null", () => {
      expect(detectSemanticIconByKeyword("unknown-random-addon")).toBeNull();
    });
  });

  describe("resolvePluginFallbackIcon", () => {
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
