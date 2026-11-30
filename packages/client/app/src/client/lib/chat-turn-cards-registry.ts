/**
 * 可选每轮回复下方产物卡提供方的进程内注册表。
 *
 * 助手消息底部的 `AnswerCards` 订阅该注册表，将本轮的工具调用摘要交给插件渲染专属卡片
 * （如 Slides 产物卡）；插件卸载或停用时自动撤销，核心不引用具体插件。
 */
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { ChatTurnCardProvider } from "@ftai/plugin-sdk-internal/app";

export const chatTurnCardsRegistry = createStore(() => ({
  providers: [] as readonly ChatTurnCardProvider[],
}));

export function registerChatTurnCardProvider(
  provider: ChatTurnCardProvider,
): () => void {
  chatTurnCardsRegistry.setState((state) => ({
    providers: [
      ...state.providers.filter((entry) => entry.id !== provider.id),
      provider,
    ],
  }));
  return () => {
    chatTurnCardsRegistry.setState((state) => ({
      providers: state.providers.filter((entry) => entry !== provider),
    }));
  };
}

export function useChatTurnCardProviders(): readonly ChatTurnCardProvider[] {
  return useStore(chatTurnCardsRegistry, (state) => state.providers);
}
