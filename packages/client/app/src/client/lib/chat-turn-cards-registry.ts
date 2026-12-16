/**
 * 可选每轮回复下方产物卡提供方的进程内注册表。
 *
 * 助手消息底部的 `AnswerCards` 订阅该注册表，将本轮的工具调用摘要交给插件渲染专属卡片
 * （如 Slides 产物卡）；插件卸载或停用时自动撤销，核心不引用具体插件。
 */
import type { ChatTurnCardProvider } from "@ftai/plugin-sdk-internal/app";
import { createProviderRegistry } from "./provider-registry.ts";

const registry = createProviderRegistry<ChatTurnCardProvider>();

export const chatTurnCardsRegistry = registry.store;
export const registerChatTurnCardProvider = registry.register;
export const useChatTurnCardProviders = registry.useProviders;
