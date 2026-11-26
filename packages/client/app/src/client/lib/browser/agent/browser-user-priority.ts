/**
 * agent 动作的回声判断。
 *
 * 两种浏览器都不让路：用户刚碰过的标签，agent 的写操作照样立即执行。
 * 这里只有回声窗口——用户站点的认法要用它：页面内跳转如果紧跟在 agent 动作之后，是 agent 引起的，
 * 不能把跳转后的站点记成用户自己去的站点。
 */

/**
 * Agent 动作的回声窗口。
 *
 * 宿主只能靠 `will-navigate` 这类粗粒度信号判断「用户在页面里发起了跳转」，
 * 而 Agent 自己点一个链接同样会触发它。窗口只需覆盖 CDP 命令返回到事件抵达宿主的延迟，
 * 取 1.5 秒已远超实测的毫秒量级，同时短到不至于吞掉用户紧随其后的真实操作。
 */
export const AGENT_ECHO_WINDOW_MS = 1_500;

/**
 * 这次「用户交互」信号是不是 Agent 自己动作的回声。
 *
 * 时间戳来自未来时按回声处理：状态不一致时宁可少认一次用户站点，也不要把 agent 去的站点记成用户的。
 */
export function isAgentInteractionEcho(input: {
  lastAgentActionAtMs: number | null;
  nowMs: number;
}): boolean {
  if (input.lastAgentActionAtMs === null) return false;
  return input.nowMs - input.lastAgentActionAtMs < AGENT_ECHO_WINDOW_MS;
}
