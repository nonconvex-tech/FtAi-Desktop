import type { ProviderModel } from "@/types/provider";
import anthropicIcon from "@/assets/model-icons/anthropic.svg";
import deepseekIcon from "@/assets/model-icons/deepseek.svg";
import doubaoIcon from "@/assets/model-icons/doubao.svg";
import ftaiIcon from "@/assets/model-icons/ftai.svg";
import geminiIcon from "@/assets/model-icons/gemini.svg";
import glmIcon from "@/assets/model-icons/glm.svg";
import gptIcon from "@/assets/model-icons/gpt.svg";
import grokIcon from "@/assets/model-icons/grok.svg";
import kimiIcon from "@/assets/model-icons/kimi.svg";
import minimaxIcon from "@/assets/model-icons/minimax.svg";
import qwenIcon from "@/assets/model-icons/qwen.svg";

export type ModelIcon = {
  url: string;
  invertInDark: boolean;
  radiusClass?: string;
};

// 预定义模型提供商图标映射表，按名称长度降序排列以优先匹配更具体的前缀
const modelIcons: Array<{ name: string; icon: ModelIcon }> = [
  {
    name: "ftai",
    icon: {
      url: ftaiIcon,
      invertInDark: false,
      radiusClass: "rounded-none",
    },
  },
  { name: "anthropic", icon: { url: anthropicIcon, invertInDark: true } },
  { name: "claude", icon: { url: anthropicIcon, invertInDark: true } },
  { name: "deepseek", icon: { url: deepseekIcon, invertInDark: true } },
  { name: "minimax", icon: { url: minimaxIcon, invertInDark: true } },
  { name: "gemini", icon: { url: geminiIcon, invertInDark: true } },
  { name: "doubao", icon: { url: doubaoIcon, invertInDark: true } },
  { name: "grok", icon: { url: grokIcon, invertInDark: true } },
  { name: "kimi", icon: { url: kimiIcon, invertInDark: true } },
  { name: "qwen", icon: { url: qwenIcon, invertInDark: true } },
  { name: "gpt", icon: { url: gptIcon, invertInDark: true } },
  { name: "glm", icon: { url: glmIcon, invertInDark: true } },
].sort((a, b) => b.name.length - a.name.length);

function modelIconKey(value: string): string {
  return value.trim().toLowerCase();
}

/** 按名字取品牌图标（如模型服务商预设的 `deepseek`），不做前缀匹配。 */
export function brandIcon(name: string): ModelIcon | undefined {
  return modelIcons.find((icon) => icon.name === name)?.icon;
}

export function modelIcon(model: ProviderModel): ModelIcon | undefined {
  const keys = [modelIconKey(model.id), modelIconKey(model.name)];
  for (const key of keys) {
    const prefixMatch = modelIcons.find((icon) => key.startsWith(icon.name));
    if (prefixMatch) return prefixMatch.icon;
  }

  return undefined;
}
