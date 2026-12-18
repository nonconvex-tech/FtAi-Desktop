/**
 * Rust 宿主版子 agent 服务（契约见 sub-agent.service.ts）。
 *
 * - 工作清单跟随主会话的 `session.watchWork`；子 agent 的历史与旧宿主状态仍走子会话的 `session.follow`。
 * - 状态：在运行就是运行中；不在运行时看它自己的部分最后一轮是否正常完成（从描述符之后算）。
 * - 面板只读：按子会话的持久事件还原消息，事件变化时合并刷新，所以按步骤更新、不逐字流式。
 *   `subagent_fork` 建的子 agent 带着父会话的历史前缀，只还原它自己的部分。
 */
import type { SubAgentService, SubAgentStatus } from "@/services/sub-agent.service";
import { logger } from "@/lib/logger";
import { messagesFromSessionEvents } from "./chat-history";
import type { FollowItem } from "./protocol";
import type { WorkResult, WorkSnapshot } from "@/types/session-work";
import { RustHostError, rustRequest, rustStream, rustWatch } from "./rust-client";
import { placeSession, sessionDevice } from "./placement";

/** 子会话跟着父会话所在的设备（子 agent 会话不在会话目录里，没人替它登记）。 */
function placeChild(sessionId: string, parentSessionId: string | undefined): void {
  const device = parentSessionId === undefined ? undefined : sessionDevice(parentSessionId);
  if (device !== undefined) placeSession(sessionId, device);
}
import type { SessionEvent } from "./session-events";

/** 子会话事件变化后合并刷新的间隔：子 agent 连续调用工具时事件很密。 */
const REFRESH_INTERVAL_MS = 250;
/** 跟随断开（宿主重启、会话读不出）后重新跟随的间隔。 */
const RETRY_INTERVAL_MS = 1000;

/**
 * 子 agent 自己的事件。分叉建出的子 agent 的日志以父会话的历史开头，宿主在继承部分之后记一个
 * `session/end-seed`（`inherited: true`）；分叉的分叉会继承上一层的标记，所以取最后一个。
 */
export function ownEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  let start: number | undefined;
  for (const event of events) {
    if (event.type === "session/end-seed" && event.data.inherited === true) start = event.seq;
  }
  return start === undefined ? events : events.filter((event) => event.seq > start);
}

/**
 * 描述符之后最后一轮是否正常完成；轮次开始时清掉（同 0.12 的 subagentTiming）。
 */
function lastTurnCompleted(events: readonly SessionEvent[]): boolean {
  let descriptorSeen = false;
  let completed = false;
  for (const event of events) {
    if (event.type === "subagent/descriptor") descriptorSeen = true;
    if (event.type === "subagent/descriptor" || event.type === "turn/start") completed = false;
    if (event.type === "turn/end" && descriptorSeen) completed = event.data.reason.kind === "completed";
  }
  return completed;
}

/**
 * 跟随一个子会话：已落盘的事件按 seq 去重后累积（断开重连时宿主从头补齐），运行状态原样交出。断开后间隔一会儿再跟随，
 * 每次断开调一次 `failed`。返回停止跟随的函数。
 */
function follow(
  sessionId: string,
  handlers: { event: (events: readonly SessionEvent[]) => void; status: (running: boolean) => void; failed: (error: unknown) => void },
): () => void {
  const controller = new AbortController();
  const events: SessionEvent[] = [];
  let through = -1;
  void (async () => {
    while (!controller.signal.aborted) {
      try {
        await rustStream<FollowItem>("session.follow", { sessionId, afterSeq: through }, (item) => {
          if (item.type === "status") handlers.status(item.running);
          else if (item.type === "event" && item.event.seq > through) {
            through = item.event.seq;
            events.push(item.event);
            handlers.event(events);
          }
        }, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        handlers.failed(error);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
    }
  })();
  return () => { controller.abort(); };
}

export const subAgentServiceRust: SubAgentService = {
  watchWork(sessionId, handler) {
    if (sessionDevice(sessionId) !== undefined) {
      handler("readonly");
      return () => {};
    }
    return rustWatch<WorkSnapshot>("session.watchWork", { sessionId }, handler, undefined, (error) => {
      // 只有确实缺少能力才走旧版子会话跟随。其他错误不能绕过任务归属检查，重连后重新核实。
      const retry = !(error instanceof RustHostError) || (error.code !== "unknown_method" && error.code !== "unavailable");
      handler(retry ? "offline" : "readonly");
      return retry;
    });
  },

  async manageWork(sessionId, command) {
    if (sessionDevice(sessionId) !== undefined) throw new RustHostError("unknown_method", "session.manageWork");
    const { results } = await rustRequest<{ results: WorkResult[] }>("session.manageWork", {
      sessionId, ...command, operationId: crypto.randomUUID(),
    });
    return results;
  },

  watchStatus(sessionId, handler, parentSessionId) {
    placeChild(sessionId, parentSessionId);
    let events: readonly SessionEvent[] = [];
    // 还没收到运行状态时按运行中显示
    let running = true;
    let shown: SubAgentStatus | undefined;
    const publish = (): void => {
      const status: SubAgentStatus = running ? "running" : lastTurnCompleted(ownEvents(events)) ? "completed" : "ended";
      if (status === shown) return;
      shown = status;
      handler(status);
    };
    publish();
    return follow(sessionId, {
      event: (all) => {
        events = all;
        publish();
      },
      status: (value) => {
        running = value;
        publish();
      },
      failed: (error) => { logger.warn("[sub-agent] 跟随子 agent 的状态失败", { sessionId, error }); },
    });
  },

  watchSession(sessionId, cwd, handlers, parentSessionId) {
    placeChild(sessionId, parentSessionId);
    let events: readonly SessionEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 补齐已落盘的事件之后宿主才给运行状态：那时先还原一次，之后有新事件时合并刷新
    let restored = false;
    const refresh = (): void => {
      timer = undefined;
      handlers.messages(messagesFromSessionEvents(sessionId, cwd, ownEvents(events)));
    };
    const stop = follow(sessionId, {
      event: (all) => {
        events = all;
        if (restored && timer === undefined) timer = setTimeout(refresh, REFRESH_INTERVAL_MS);
      },
      status: () => {
        if (restored) return;
        restored = true;
        refresh();
      },
      failed: (error) => {
        logger.warn("[sub-agent] 读取子 agent 会话失败", { sessionId, error });
        handlers.failed();
      },
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  },
};
