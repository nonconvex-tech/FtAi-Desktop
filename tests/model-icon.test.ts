import { describe, expect, it } from "vitest";
import { modelIcon } from "@/services/model-icon.service";

describe("modelIcon", () => {
  it("正确匹配各类常见模型的前缀并返回图标信息", () => {
    const models = [
      { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
      { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
      { id: "deepseek-v4-pro", name: "Deepseek V4 Pro" },
      { id: "grok-4.6", name: "Grok 4.6" },
      { id: "kimi-k3", name: "Kimi K3" },
      { id: "doubao-pro-32k", name: "Doubao Pro" },
      { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash" },
      { id: "glm-4-plus", name: "GLM-4 Plus" },
      { id: "minimax-text-01", name: "MiniMax-Text-01" },
      { id: "qwen-max", name: "Qwen Max" },
      { id: "ftai-default", name: "FtAi Default" },
    ];

    for (const model of models) {
      const icon = modelIcon(model);
      expect(icon).toBeDefined();
      expect(icon?.url).toBeTruthy();
      // 在 Electron 生产环境下，不能使用绝对根路径 /model-icons/*.svg
      expect(icon?.url.startsWith("/model-icons/")).toBe(false);
    }
  });

  it("ftai 图标保留特有的样式属性配置", () => {
    const icon = modelIcon({ id: "ftai-main", name: "FtAi Main" });
    expect(icon).toBeDefined();
    expect(icon?.invertInDark).toBe(false);
    expect(icon?.radiusClass).toBe("rounded-none");
  });

  it("当 id 或 name 任一匹配前缀时均可解析图标", () => {
    const byId = modelIcon({ id: "gpt-custom-id", name: "Custom Name" });
    const byName = modelIcon({ id: "custom-id", name: "GPT Custom" });

    expect(byId).toBeDefined();
    expect(byName).toBeDefined();
  });

  it("未知模型返回 undefined", () => {
    const unknown = modelIcon({ id: "unknown-model-xyz", name: "Unknown Model" });
    expect(unknown).toBeUndefined();
  });
});
