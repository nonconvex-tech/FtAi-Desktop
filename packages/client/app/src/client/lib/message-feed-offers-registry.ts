/**
 * 能提供消息来源的功能的进程内注册表。
 *
 * 功能关着时宿主一半不加载，来源注册不了；界面一半常驻，在这里登记「开启后会有这个来源」，
 * 列来源的插件据此先画出一行，引导用户去开启。插件整个不可用（如没有权限）时界面一半也不加载，登记随之没有。
 */
import type { MessageFeedOffer } from "@ftai/plugin-sdk-internal/app";
import { createProviderRegistry } from "./provider-registry.ts";

const registry = createProviderRegistry<MessageFeedOffer>();

export const registerMessageFeedOffer = registry.register;
export const useMessageFeedOffers = registry.useProviders;
