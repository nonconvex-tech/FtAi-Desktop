/**
 * Rust 宿主版子 agent 与轻量后台控制服务（契约见 sub-agent.service.ts）。
 *
 * - 子 agent 是宿主上一个 `origin: subagent` 的会话（侧栏不显示）；状态按描述符之后最后一轮的 `turn/end` 精确区分为
 *   `running` / `completed` / `failed` / `stopped`。
 * - 面板只读：按子会话的持久事件还原消息，事件变化时合并刷新，所以按步骤更新、不逐字流式。
 *   `subagent_fork` 建的子 agent 带着父会话的历史前缀，只还原它自己的部分。
 */
import type {
  BackgroundState,
  SubAgentResumeOutcome,
  SubAgentService,
  SubAgentStatus,
} from "@/services/sub-agent.service";
import { logger } from "@/lib/logger";
import { messagesFromSessionEvents } from "./chat-history";
import type { FollowItem } from "./protocol";
import { rustRequest, rustStream } from "./rust-client";
import { placeSession, sessionDevice } from "./placement";
import type { SessionEvent } from "./session-events";

/** 子会话跟着父会话所在的设备（子 agent 会话不在会话目录里，没人替它登记）。 */
function placeChild(sessionId: string, parentSessionId: string | undefined): void {
  const device = parentSessionId === undefined ? undefined : sessionDevice(parentSessionId);
  if (device !== undefined) placeSession(sessionId, device);
}

/** 子会话事件变化后合并刷新的间隔：子 agent 连续调用工具时事件很密。 */
const REFRESH_INTERVAL_MS = 250;
/** 跟随断开（宿主重启、会话读不出）后重新跟随的间隔。 */
const RETRY_INTERVAL_MS = 1000;

export const EMPTY_BACKGROUND_STATE: BackgroundState = {
  autoWakePaused: null,
  runningJobs: [],
};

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
 * 描述符之后最后一轮的终态分类：
 * - `completed` / `max-tokens` -> `"completed"`
 * - `error` -> `"failed"`
 * - 其余（`aborted` / `interrupted` / `blocked` 或尚无 `turn/end`）-> `"stopped"`
 */
export function terminalStatus(events: readonly SessionEvent[]): Exclude<SubAgentStatus, "running"> {
  let descriptorSeen = false;
  let result: Exclude<SubAgentStatus, "running"> = "stopped";
  for (const event of events) {
    if (event.type === "subagent/descriptor") {
      descriptorSeen = true;
      result = "stopped";
    } else if (event.type === "turn/start") {
      result = "stopped";
    } else if (event.type === "turn/end" && descriptorSeen) {
      const kind = event.data.reason.kind;
      if (kind === "completed" || kind === "max-tokens") result = "completed";
      else if (kind === "error") result = "failed";
      else result = "stopped";
    }
  }
  return result;
}

function isPermanentStreamError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return code === "session_not_found" || code === "method_not_found" || code === "gateway/not-found";
}

/**
 * 跟随一个子会话：已落盘的事件按 seq 去重后累积（断开重连时宿主从头补齐），运行状态原样交出。断开后间隔一会儿再跟随，
 * 遇到永久不存在的错误时停止重试以免刷日志。返回停止跟随的函数。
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
        if (isPermanentStreamError(error)) return;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
    }
  })();
  return () => { controller.abort(); };
}

export const subAgentServiceRust: SubAgentService = {
  watchStatus(sessionId, handler, parentSessionId) {
    placeChild(sessionId, parentSessionId);
    let events: readonly SessionEvent[] = [];
    // 还没收到运行状态时按运行中显示
    let running = true;
    let shown: SubAgentStatus | undefined;
    const publish = (): void => {
      const status: SubAgentStatus = running ? "running" : terminalStatus(ownEvents(events));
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
      failed: (error) => {
        logger.warn("[sub-agent] 跟随子 agent 的状态失败", { sessionId, error });
        if (isPermanentStreamError(error)) {
          running = false;
          publish();
        }
      },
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

  watchBackground(sessionId, handler) {
    const controller = new AbortController();
    const device = sessionDevice(sessionId);
    handler(EMPTY_BACKGROUND_STATE);
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          await rustStream<BackgroundState>(
            "session.watchBackground",
            { sessionId },
            (snapshot) => {
              handler({
                autoWakePaused: snapshot.autoWakePaused ?? null,
                runningJobs: Array.isArray(snapshot.runningJobs) ? snapshot.runningJobs : [],
              });
            },
            controller.signal,
            device,
          );
        } catch (error) {
          if (controller.signal.aborted) return;
          if (isPermanentStreamError(error)) {
            handler(EMPTY_BACKGROUND_STATE);
            return;
          }
          logger.warn("[sub-agent] 跟随会话后台状态失败", { sessionId, error });
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
      }
    })();
    return () => { controller.abort(); };
  },

  async stop(parentSessionId, childSessionId) {
    const res = await rustRequest<{ stopped?: boolean }>(
      "subagent.stop",
      { sessionId: parentSessionId, childSessionId },
      undefined,
      sessionDevice(parentSessionId),
    );
    return !!res?.stopped;
  },

  async stopAll(parentSessionId) {
    const res = await rustRequest<{ stopped?: string[] }>(
      "subagent.stopAll",
      { sessionId: parentSessionId },
      undefined,
      sessionDevice(parentSessionId),
    );
    return Array.isArray(res?.stopped) ? res.stopped : [];
  },

  async resume(parentSessionId, childSessionIds, prompt) {
    const res = await rustRequest<{ outcomes?: SubAgentResumeOutcome[] }>(
      "subagent.resume",
      {
        sessionId: parentSessionId,
        childSessionIds: [...childSessionIds],
        ...(prompt ? { prompt } : {}),
      },
      undefined,
      sessionDevice(parentSessionId),
    );
    return Array.isArray(res?.outcomes) ? res.outcomes : [];
  },

  async transferInherited(oldSessionId, newSessionId) {
    const res = await rustRequest<{ transferred?: number }>(
      "subagent.transferInherited",
      { oldSessionId, newSessionId },
      undefined,
      sessionDevice(newSessionId),
    );
    return typeof res?.transferred === "number" ? res.transferred : 0;
  },

  async killJob(sessionId, jobId) {
    await rustRequest(
      "jobs.kill",
      { sessionId, jobId },
      undefined,
      sessionDevice(sessionId),
    );
  },

  async killAllJobs(sessionId) {
    const res = await rustRequest<{ stopped?: number }>(
      "jobs.killAll",
      { sessionId },
      undefined,
      sessionDevice(sessionId),
    );
    return typeof res?.stopped === "number" ? res.stopped : 0;
  },
};
