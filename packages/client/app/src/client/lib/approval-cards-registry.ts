/**
 * 可选自定义审批卡提供方的进程内注册表。
 *
 * 聊天输入框上方的 `ApprovalCard` 订阅该注册表，将符合条件的本机工具审批交给一方插件自定义
 * 标题、元信息与同意/拒绝分组选项；插件停用或卸载时自动撤销，开源核心不引用具体商业插件。
 */
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { ApprovalCardProvider } from "@ftai/plugin-sdk-internal/app";

export const approvalCardsRegistry = createStore(() => ({
  providers: [] as readonly ApprovalCardProvider[],
}));

export function registerApprovalCardProvider(
  provider: ApprovalCardProvider,
): () => void {
  approvalCardsRegistry.setState((state) => ({
    providers: [
      ...state.providers.filter((entry) => entry.id !== provider.id),
      provider,
    ],
  }));
  return () => {
    approvalCardsRegistry.setState((state) => ({
      providers: state.providers.filter((entry) => entry !== provider),
    }));
  };
}

export function getApprovalCardProvider(
  id: string,
): ApprovalCardProvider | undefined {
  return approvalCardsRegistry
    .getState()
    .providers.find((provider) => provider.id === id);
}

export function useApprovalCardProviders(): readonly ApprovalCardProvider[] {
  return useStore(approvalCardsRegistry, (state) => state.providers);
}
