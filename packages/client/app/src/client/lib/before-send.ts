import type { ComposerSendRequest, FeatureComposer } from "@ftai/plugin-sdk/features";

/** 发送钩子的结论：放行、取消（插件或用户取消），或插件出错（按取消处理并提示用户）。 */
export type BeforeSendDecision = "proceed" | "cancel" | "failed";

/** 一个功能的发送钩子；`id` 是功能 id。 */
export interface BeforeSendHook {
  id: string;
  beforeSend: NonNullable<FeatureComposer["beforeSend"]>;
}

const ABORTED = Symbol("aborted");

function untilAborted(signal: AbortSignal): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
}

/**
 * 按注册顺序逐个等待插件的发送钩子，一个返回 cancel 就不发。插件可能来自第三方：抛错或返回别的值按 failed 处理
 * （fail-closed）。放行之后宿主先组装提示词、再在 pre-step 拒绝，被拒的消息会直接丢掉；不发至少能把输入留在框里。
 * 每个钩子都与 `signal` 竞速：Stop、功能撤销等中止时立即返回 cancel，不等钩子自己结束。
 * @param hooks - 发送开始时的钩子快照，按注册顺序。
 * @param request - 交给钩子的发送。
 * @param signal - 中止这次等待。
 * @param onError - 钩子出错时调用（记日志）。
 * @returns 放行、取消或出错。
 */
export async function runBeforeSendHooks(
  hooks: readonly BeforeSendHook[],
  request: ComposerSendRequest,
  signal: AbortSignal,
  onError: (id: string, error: unknown) => void,
): Promise<BeforeSendDecision> {
  for (const { id, beforeSend } of hooks) {
    if (signal.aborted) return "cancel";
    let decision: unknown;
    try {
      // 包一层 then：钩子同步抛错也走 catch
      decision = await Promise.race([Promise.resolve().then(() => beforeSend(request, signal)), untilAborted(signal)]);
    } catch (error) {
      if (signal.aborted) return "cancel";
      onError(id, error);
      return "failed";
    }
    if (decision === ABORTED || signal.aborted || decision === "cancel") return "cancel";
    if (decision !== "proceed") {
      onError(id, new Error(`beforeSend returned ${String(decision)}`));
      return "failed";
    }
  }
  return "proceed";
}

/**
 * 输入框主按钮此刻是什么：等待发送钩子放行时是 Stop（只取消这次等待）；运行中且输入框是空的是 Stop（停止这一轮）；
 * 其余是发送（运行中有内容时按设置排队或插话）。
 * @param state - 是否在等待放行、是否在运行、输入框里有没有内容。
 */
export function composerPrimaryAction(state: { preparing: boolean; streaming: boolean; hasPayload: boolean }): "send" | "stop" | "cancelPreparing" {
  if (state.preparing) return "cancelPreparing";
  if (state.streaming && !state.hasPayload) return "stop";
  return "send";
}
