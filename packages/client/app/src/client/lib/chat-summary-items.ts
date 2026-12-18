import type { Message, PresentedFile, TurnChangeSummary } from "@/types";

/** 摘要卡片里应用自己的区块（子 Agent、后台命令、产出）默认显示的行数，多出的经「查看全部」在卡片里展开；同来源一块的 3 行。 */
export const CHAT_SUMMARY_ROWS = 3;

export interface SessionSubAgent {
  sessionId: string;
  label?: string;
}

/**
 * 按消息数组缓存的派生结果：轨迹里每条子 agent 回报、输入框上方的进度条与摘要卡片都各自来取，
 * 同一份消息只算一遍（流式时每帧一份新数组）。返回值是共享的，调用方不能修改。
 */
function memoized<T>(compute: (messages: readonly Message[]) => T) {
  const cache = new WeakMap<readonly Message[], T>();
  return (messages: readonly Message[]): T => {
    if (cache.has(messages)) return cache.get(messages)!;
    const value = compute(messages);
    cache.set(messages, value);
    return value;
  };
}

/** 会话里派出的子 agent（消息里宿主记下的 subagent 记录），按派出的先后；同一个只记一次。 */
export const sessionSubAgents = memoized((messages): readonly SessionSubAgent[] => {
  const seen = new Set<string>();
  const agents: SessionSubAgent[] = [];
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "subagent" || seen.has(block.sessionId)) continue;
      seen.add(block.sessionId);
      agents.push(block.label === undefined ? { sessionId: block.sessionId } : { sessionId: block.sessionId, label: block.label });
    }
  }
  return agents;
});

/** 摘要卡片里子 agent 的顺序：进行中的在前，两组里都是新派出的在前。 */
export function orderSubAgents<T extends SessionSubAgent>(agents: readonly T[], running: (sessionId: string) => boolean): T[] {
  // running 只对每个 agent 取一次：它读的是实时状态，两次读取之间变化会让同一个 agent 重复或丢失。
  const active: T[] = [];
  const finished: T[] = [];
  for (const agent of [...agents].reverse()) (running(agent.sessionId) ? active : finished).push(agent);
  return [...active, ...finished];
}

/**
 * 输入框上方显示的一批子 agent：从最早派出、还在进行中的那个起，之后派出的都算（包括已结束的），同一批还在跑时能一起看到进度；
 * 都结束了为空，这一行随之消失。按派出的先后。
 */
export function activeSubAgentBatch<T extends SessionSubAgent>(agents: readonly T[], running: (sessionId: string) => boolean): T[] {
  const first = agents.findIndex((agent) => running(agent.sessionId));
  return first === -1 ? [] : agents.slice(first);
}

/** 一轮产出的来源：这一轮的改动记录与 `present` 交付的文件，与回复下方的产物卡同一份输入。 */
export interface TurnOutputSource {
  summary?: TurnChangeSummary;
  presented: readonly PresentedFile[];
}

/** 会话里各轮产出的来源，新的一轮在前；既没有改动记录也没有交付的轮次跳过。 */
export const sessionTurnOutputs = memoized((messages): readonly TurnOutputSource[] => {
  const sources: TurnOutputSource[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || (!message.turnChanges && !message.presentedFiles?.length)) continue;
    sources.push({ ...(message.turnChanges ? { summary: message.turnChanges } : {}), presented: message.presentedFiles ?? [] });
  }
  return sources;
});

/**
 * 各轮产出来源的标识，用来判断要不要重新统计：改动记录按会话与序号（同一轮记录多次时序号会变），交付按事件序号。
 * 流式增量不改变它，卡片不会逐 token 重算。
 */
export function turnOutputsKey(sources: readonly TurnOutputSource[]): string {
  return JSON.stringify(sources.map((source) => [source.summary?.sessionId ?? null, source.summary?.seq ?? null, source.presented.map((file) => file.seq)]));
}

/** 把每轮的产物合成会话的「产出」：新的一轮在前，轮内保持产物卡的顺序；同一个文件（按统一分隔符）只留最新一轮的那一项。 */
export function mergeSessionArtifacts<T extends { path: string }>(turns: readonly (readonly T[])[]): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const artifacts of turns) {
    for (const artifact of artifacts) {
      const key = artifact.path.replace(/\\/g, "/");
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(artifact);
    }
  }
  return merged;
}
