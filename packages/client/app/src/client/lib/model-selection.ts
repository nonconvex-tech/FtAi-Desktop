import type { ProviderEntry, ProviderModel } from "@/types/provider";
import type { ActiveChatReasoningEffort, PermissionMode } from "@/types";
import { isManagedProvider } from "./managed-providers";

export interface ModelSelection {
  providerName: string;
  model: string;
}

function findProvider(providers: readonly ProviderEntry[], name: string): ProviderEntry | undefined {
  return providers.find((entry) => entry.name === name);
}

/** provider 与模型是否都在当前可用列表里。 */
export function isModelAvailable(
  providers: readonly ProviderEntry[],
  providerName: string | undefined,
  modelId: string | undefined,
): boolean {
  if (!providerName || !modelId) return false;
  return findProvider(providers, providerName)?.models.some((model) => model.id === modelId) ?? false;
}

export const NO_MODEL: ModelSelection = Object.freeze({ providerName: "", model: "" });

/** 订阅不授权自动审批。只收紧当前任务，不改用户记住的全局偏好。 */
export function modelPermission(provider: ProviderEntry | undefined, mode: PermissionMode = "autoReview"): PermissionMode {
  return provider?.subscription && mode === "autoReview" ? "request" : mode;
}

/**
 * 一旦会话记过选择，服务商和模型就是不可拆分的计费来源。路由下线或记录不完整时保留原快照但禁止发送，
 * 等用户重选或原路由恢复。只有从未选择模型的会话可以采用非订阅默认值。
 */
export function resolveModelSelection(
  providers: readonly ProviderEntry[],
  snapshot: { providerName?: string; model?: string },
  fallback: ModelSelection,
): ModelSelection {
  const explicit = snapshot.providerName !== undefined || snapshot.model !== undefined;
  const { providerName, model } = explicit ? snapshot : fallback;
  if (!providerName || !model) return NO_MODEL;
  const provider = findProvider(providers, providerName);
  if (!provider || (!explicit && provider.subscription) || !provider.models.some(item => item.id === model)) return NO_MODEL;
  return { providerName, model };
}

/** 可选的推理强度，从低到高，与各自的文案键。 */
export const EFFORTS: readonly ActiveChatReasoningEffort[] = ["low", "medium", "high", "xhigh"];
export const EFFORT_LABELS: Record<ActiveChatReasoningEffort, string> = {
  low: "chat.composer.effortLow",
  medium: "chat.composer.effortMedium",
  high: "chat.composer.effortHigh",
  xhigh: "chat.composer.effortXHigh",
};

/** 发给宿主的推理强度：只在模型支持这一档时带上，没有可选档位的模型（第三方提供方多半如此）带了宿主会拒绝。 */
export function supportedEffort<E extends string>(model: Pick<ProviderModel, "reasoningEfforts"> | undefined, effort: E | undefined): E | undefined {
  return effort !== undefined && model?.reasoningEfforts.includes(effort) === true ? effort : undefined;
}

/**
 * 界面上的模型名（输入框的模型按钮与回答的用量弹层共用）：账号托管路由只写模型名，
 * 其余在前面带上提供方名；不在当前的模型目录里时回退到 id。
 */
export function modelLabel(providers: readonly ProviderEntry[], selection: ModelSelection): string {
  const provider = findProvider(providers, selection.providerName);
  const name = provider?.models.find((model) => model.id === selection.model)?.name ?? selection.model;
  return isManagedProvider(selection.providerName) ? name : `${provider?.displayName ?? selection.providerName} / ${name}`;
}

/**
 * 目录里选着的这一项是不是 Orchestrator 项：宿主给配了模型对的路由在模型清单末尾加的合成项，带着它用的两个模型的 id。
 * 选它就是开这个模式——会话按轮在规划模型与执行模型之间切换；它没有可选的推理强度。一条路由可以有几项，各有自己的 id，
 * 所以按这个标记认，不按 id。目录里没有选着的这一项时为 undefined。
 */
export function selectedOrchestrator(
  providers: readonly ProviderEntry[],
  selection: ModelSelection,
): NonNullable<ProviderModel["orchestrator"]> | undefined {
  const provider = findProvider(providers, selection.providerName);
  return provider?.models.find((model) => model.id === selection.model)?.orchestrator;
}

/**
 * Orchestrator 会话这一阶段实际在跑的模型的名字。执行模型可以是目录里不列出的，这时回退到 id；选的不是 Orchestrator 项
 * 或目录里没有它时为 undefined。
 */
export function orchestratorModelName(
  providers: readonly ProviderEntry[],
  selection: ModelSelection,
  phase: "planning" | "executing",
): string | undefined {
  const pair = selectedOrchestrator(providers, selection);
  if (!pair) return undefined;
  const id = phase === "executing" ? pair.executor : pair.planner;
  const provider = findProvider(providers, selection.providerName);
  return provider?.models.find((model) => model.id === id)?.name ?? id;
}
