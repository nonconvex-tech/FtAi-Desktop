/**
 * 可选对话来源提供方的进程内注册表。
 *
 * 开源内置插件 `@ftai/plugin-sources` 负责从会话活动汇总内置来源（文件、链接、数据源、MCP、网页搜索），
 * 并按 `order` 合并所有由其他插件注册的 `ChatSourceProvider`；卸载时自动撤销。
 */
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { ChatSourceProvider } from "@ftai/plugin-sdk-internal/app";

export const chatSourcesRegistry = createStore(() => ({
  providers: [] as readonly ChatSourceProvider[],
}));

export function getChatSourceProviders(): readonly ChatSourceProvider[] {
  return chatSourcesRegistry.getState().providers;
}

export function registerChatSourceProvider(
  provider: ChatSourceProvider,
): () => void {
  chatSourcesRegistry.setState((state) => ({
    providers: [
      ...state.providers.filter((entry) => entry.id !== provider.id),
      provider,
    ],
  }));
  return () => {
    chatSourcesRegistry.setState((state) => ({
      providers: state.providers.filter((entry) => entry !== provider),
    }));
  };
}

export function useChatSourceProviders(): readonly ChatSourceProvider[] {
  return useStore(chatSourcesRegistry, (state) => state.providers);
}
