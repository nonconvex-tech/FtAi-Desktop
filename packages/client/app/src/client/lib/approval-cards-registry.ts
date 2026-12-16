/**
 * 可选自定义审批卡提供方的进程内注册表。
 *
 * 聊天输入框上方的 `ApprovalCard` 订阅该注册表，将符合条件的本机工具审批交给一方插件自定义
 * 标题、元信息与同意/拒绝分组选项；插件停用或卸载时自动撤销，开源核心不引用具体商业插件。
 */
import type { ApprovalCardProvider } from "@ftai/plugin-sdk-internal/app";
import { createProviderRegistry } from "./provider-registry.ts";

const registry = createProviderRegistry<ApprovalCardProvider>();

export const approvalCardsRegistry = registry.store;
export const registerApprovalCardProvider = registry.register;
export const useApprovalCardProviders = registry.useProviders;

export function getApprovalCardProvider(
  id: string,
): ApprovalCardProvider | undefined {
  return approvalCardsRegistry
    .getState()
    .providers.find((provider) => provider.id === id);
}
