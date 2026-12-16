/**
 * 可选对话来源提供方的进程内注册表。
 *
 * 开源内置插件 `@ftai/plugin-sources` 负责从会话活动汇总内置来源（文件、链接、数据源、MCP、网页搜索），
 * 并按 `order` 合并所有由其他插件注册的 `ChatSourceProvider`；卸载时自动撤销。
 */
import type { ChatSourceProvider } from "@ftai/plugin-sdk-internal/app";
import { createProviderRegistry } from "./provider-registry.ts";

const registry = createProviderRegistry<ChatSourceProvider>();

export const chatSourcesRegistry = registry.store;
export const registerChatSourceProvider = registry.register;
export const useChatSourceProviders = registry.useProviders;
