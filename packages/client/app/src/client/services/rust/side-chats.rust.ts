/**
 * 侧聊记录（sessions 插件的 `ftaiSessions.listSideChats`、`forkSideChat`）：会话目录据此把侧聊挡在会话列表之外，
 * 历史只还原侧聊自己的轮次。
 *
 * - 侧聊只由界面分叉，记录在宿主的数据目录里：第一次订阅时读一次全部记录，之后分叉出的直接记进来；宿主重启不丢记录，
 *   不必重读。
 * - 分叉进行中，宿主可能先把新会话推进会话目录、再返回分叉结果。这段时间里来源会话新出现的分叉子会话先不列出
 *   （`forking`），否则侧聊会在侧栏里闪一下。
 * - 会话目录要等记录读到才算到齐，否则上次留下的侧聊会先出现在侧栏里；读失败也算到齐（侧聊会出现在侧栏里，但应用照常可用）。
 */
import type { SideChat } from "@/types/host/sessions";
import { translate } from "@/i18n";
import { logger } from "@/lib/logger";
import { RustHostError, rustRequest } from "./rust-client";

/** 会话目录合成时要的侧聊信息。 */
export interface SideChatIndex {
  /** 侧聊记录已经读到（或读失败了）。 */
  readonly loaded: boolean;
  has(sessionId: string): boolean;
  /** 这个会话正在分叉侧聊。 */
  forking(sessionId: string): boolean;
}

/** 侧聊 id → 侧聊自己的内容从哪个事件之后开始。只增不减：侧聊归档后仍要挡在归档列表之外。 */
const starts = new Map<string, number>();
/** 正在分叉侧聊的来源会话及其进行中的次数。 */
const forkingSources = new Map<string, number>();
const listeners = new Set<() => void>();
let loaded = false;
let loading = false;

function changed(): void {
  for (const listener of listeners) listener();
}

function load(): void {
  if (loading) return;
  loading = true;
  void rustRequest<SideChat[]>("ftaiSessions.listSideChats").then((sideChats) => {
    for (const { sessionId, startSeq } of sideChats) starts.set(sessionId, startSeq);
  }, (error: unknown) => {
    logger.error("[side-chat] 读取侧聊记录失败", error);
  }).finally(() => {
    loaded = true;
    changed();
  });
}

/** 订阅侧聊记录的变化（读到记录、分叉开始与结束）；返回取消订阅。第一次订阅时读记录。 */
export function onSideChatsChanged(listener: () => void): () => void {
  listeners.add(listener);
  load();
  return () => { listeners.delete(listener); };
}

export const sideChatIndex: SideChatIndex = {
  get loaded() { return loaded; },
  has: (sessionId) => starts.has(sessionId),
  forking: (sessionId) => forkingSources.has(sessionId),
};

/** 侧聊自己的内容从哪个事件之后开始；不是侧聊时为 undefined。 */
export function sideChatStart(sessionId: string): number | undefined {
  return starts.get(sessionId);
}

/**
 * 在宿主上分叉出一个侧聊并记下它。
 * @param sessionId - 来源：主对话，或侧聊（编辑重发时）。
 * @param atSeq - 分叉点（含）；省略时取最近一轮完成之后。
 * @returns 新侧聊的会话 id。
 */
export async function forkSideChat(sessionId: string, atSeq?: number): Promise<string> {
  forkingSources.set(sessionId, (forkingSources.get(sessionId) ?? 0) + 1);
  changed();
  try {
    const sideChat = await rustRequest<SideChat>("ftaiSessions.forkSideChat", { sessionId, ...(atSeq === undefined ? {} : { atSeq }) });
    starts.set(sideChat.sessionId, sideChat.startSeq);
    return sideChat.sessionId;
  } catch (error) {
    // 主对话还没有完成的一轮时没有可以分叉的位置
    if (error instanceof RustHostError && error.code === "session/fork-unavailable") throw new Error(translate("sidePanel.sideChat.nothingToFork"));
    throw error;
  } finally {
    const count = (forkingSources.get(sessionId) ?? 1) - 1;
    if (count > 0) forkingSources.set(sessionId, count);
    else forkingSources.delete(sessionId);
    changed();
  }
}
