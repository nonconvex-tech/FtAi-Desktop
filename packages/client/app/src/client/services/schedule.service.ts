/**
 * 已安排：任务存在 Rust 宿主上，由宿主到点把提醒投递到任务所属的会话（apps/rust-host/plugins/schedule）。
 * 界面只镜像宿主的任务目录：宿主每次改动任务（创建、修改、投递、删除）都推一次变化，订阅方重新读目录；
 * 宿主重启后重订时也先推一次，同样重新读。
 */
import type {
  ScheduleCatalogEntry, ScheduleCreateRequest, ScheduleDeliveryRecord, ScheduleMissCode, ScheduleRecord,
  ScheduleSuggestion, ScheduleSuggestRequest, ScheduleTaskRequest, ScheduleTimingChange, ScheduleToolError,
} from "@/types/host/schedule";
import { createChangeFeed } from "@/lib/utils";
import { deliveredTurnOutcome, type TurnOutcome } from "./rust/chat-events";
import type { FollowItem } from "./rust/protocol";
import { rustStream } from "./rust/rust-client";
import type { SessionEvent } from "./rust/session-events";
import { ftaiSchedule, watchScheduleChanges } from "./rust/schedule.rust";

export type {
  ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleRecord, ScheduleTimingChange,
} from "@/types/host/schedule";
export type { TurnOutcome } from "./rust/chat-events";

/**
 * 操作被宿主拒绝的原因（稳定的错误码，界面据此翻译）：输入不合规（`ScheduleToolError` 的码，宿主的类型是字符串，
 * 取值见它的说明），或没做成（`ScheduleMissCode`）。
 */
export type ScheduleErrorCode = ScheduleToolError["code"] | ScheduleMissCode;

/** 宿主拒绝了这次操作；`code` 见 {@link ScheduleErrorCode}。 */
export class ScheduleError extends Error {
  constructor(readonly code: ScheduleErrorCode, message: string = code) {
    super(message);
    this.name = "ScheduleError";
  }
}

/** 定位一个任务：任务 id 与它绑定的会话（宿主按两者一起核对）。 */
export type ScheduleTaskRef = Pick<ScheduleCatalogEntry, "id" | "sessionId">;

/** 新建任务：标题、指令与恰好一种规则（模型工具的创建参数）。 */
export type ScheduleCreateInput = Omit<ScheduleCreateRequest, "after_seconds">;

/** 修改任务：给出的字段替换原值，没给的不变；只改标题或指令不会重算下次运行。 */
export interface ScheduleChange {
  title?: string;
  prompt?: string;
  timing?: ScheduleTimingChange;
  newChatPerRun?: boolean;
  archiveSuccessfulRuns?: boolean;
}

/** 一页发送记录，新的在前；`nextBefore` 是取更早一页的游标，没有更早的时为 undefined。 */
export interface ScheduleHistoryPage {
  records: ScheduleDeliveryRecord[];
  nextBefore?: string;
}

/** 第一个订阅者到来时常驻订阅；宿主每次（含重启后重订）先推一次，订阅方因此重新读目录。 */
const subscribeChanges = createChangeFeed(watchScheduleChanges);

/** 宿主返回的错误值（带 `code` 的结果）换成异常；其余原样返回。 */
function orThrow<T extends object>(value: T): Exclude<T, { readonly code: unknown }> {
  if ("code" in value) {
    const failure = value as { readonly code: ScheduleErrorCode; readonly message?: string };
    throw new ScheduleError(failure.code, failure.message);
  }
  return value as Exclude<T, { readonly code: unknown }>;
}

/** 目录条目里的任务记录：宿主修改时按完整的记录核对，不能带上目录附加的字段。 */
function recordOf(entry: ScheduleCatalogEntry): ScheduleRecord {
  const { sessionId: _sessionId, status: _status, lastDelivery: _lastDelivery, ...record } = entry;
  return record as ScheduleRecord;
}

function taskRequest(task: ScheduleTaskRef): ScheduleTaskRequest {
  return { sessionId: task.sessionId, id: task.id };
}

export const scheduleService = {
  /** 全部任务（进行中、暂停与已结束的），按下次运行时间排列。 */
  async catalog(): Promise<ScheduleCatalogEntry[]> {
    return ftaiSchedule.catalog();
  },

  /** 按最近的对话生成推荐，调用一次模型；对话新的在前，宿主去掉定时运行的再取最近的一批。没有调用模型（没有可依据的对话、订阅模型）时为 null。 */
  async suggest(request: ScheduleSuggestRequest): Promise<ScheduleSuggestion[] | null> {
    return ftaiSchedule.suggest(request);
  },

  /**
   * 在会话里建一个任务，到点时投递到这个会话。`titleFromChat` 时标题只是占位，宿主改用会话第一次由模型起的标题。
   * @throws ScheduleError 输入不合法（如时间已过）或会话收不到投递时。
   */
  async create(sessionId: string, input: ScheduleCreateInput, options: { titleFromChat?: boolean } = {}): Promise<ScheduleRecord> {
    const result = await ftaiSchedule.create({ ...input, ...options, sessionId });
    return orThrow(result).record;
  },

  /**
   * 修改任务。宿主按打开编辑时的记录核对，期间任务已投递或被别处改过时拒绝（`schedule_conflict`）。
   * @throws ScheduleError 找不到、已结束、有冲突或输入不合法时。
   */
  async update(entry: ScheduleCatalogEntry, change: ScheduleChange): Promise<ScheduleRecord> {
    const { timing, ...content } = change;
    const result = await ftaiSchedule.update({
      ...taskRequest(entry),
      expected: recordOf(entry),
      ...content,
      ...(timing === undefined ? {} : { change: timing }),
    });
    const updated = orThrow(result);
    return updated.record;
  },

  /** 暂停：不再投递，规则与发送记录不变。 */
  async pause(task: ScheduleTaskRef): Promise<void> {
    orThrow(await ftaiSchedule.pause(taskRequest(task)));
  },

  /** 恢复：重复任务从现在重新算下次运行，暂停期间错过的不补。 */
  async resume(task: ScheduleTaskRef): Promise<void> {
    orThrow(await ftaiSchedule.resume(taskRequest(task)));
  },

  /** 立即运行一次，不改变下次运行时间；投递已被会话确认后返回。 */
  async trigger(task: ScheduleTaskRef): Promise<void> {
    orThrow(await ftaiSchedule.trigger(taskRequest(task)));
  },

  /** 删除任务，连同它的发送记录；已经投递到会话里的消息不受影响。找不到时宿主返回 `deleted: false` 与 `code`。 */
  async remove(task: ScheduleTaskRef): Promise<void> {
    orThrow(await ftaiSchedule.delete(taskRequest(task)));
  },

  /** 把一个会话的全部任务转给接替它的会话（编辑重发）。 */
  async transfer(fromSessionId: string, toSessionId: string): Promise<void> {
    orThrow(await ftaiSchedule.transfer({ fromSessionId, toSessionId }));
  },

  /**
   * 一页发送记录，新的在前。
   * @param before - 上一页的 `nextBefore`；不给时从最新的开始。
   */
  async history(task: ScheduleTaskRef, limit: number, before?: string): Promise<ScheduleHistoryPage> {
    const result = await ftaiSchedule.history({
      ...taskRequest(task),
      limit,
      ...(before === undefined ? {} : { before }),
    });
    const page = orThrow(result);
    return { records: page.records, ...(page.nextBefore === undefined ? {} : { nextBefore: page.nextBefore }) };
  },

  /**
   * 一次投递（任务发送记录里的消息）引起的那一轮的结局。会话不一定开在界面上，也可能早已跑完，
   * 所以不靠界面跟随这段运行，而是读宿主的会话事件；等待期间跟随会话，宿主保持它打开、推送新事件。
   */
  deliveryOutcome(sessionId: string, messageId: string): Promise<TurnOutcome> {
    return followDelivery(sessionId, messageId);
  },

  /** 任务目录可能变了（宿主改动了任务，或宿主重启后重订）；返回取消订阅的函数。 */
  onChanged(handler: () => void): () => void {
    return subscribeChanges(handler);
  },
};

/**
 * 从头跟随会话的事件（`session.follow`，宿主跟随期间保持会话打开），每来一条重算一次，有结局就停止跟随。
 * 跟随中断（宿主重启）时拒绝。
 */
function followDelivery(sessionId: string, messageId: string): Promise<TurnOutcome> {
  return new Promise<TurnOutcome>((resolve, reject) => {
    const controller = new AbortController();
    const events: SessionEvent[] = [];
    rustStream<FollowItem>("session.follow", { sessionId, afterSeq: -1 }, (item) => {
      if (controller.signal.aborted) return;
      if (item.type === "error") {
        controller.abort();
        resolve("failed");
        return;
      }
      if (item.type !== "event") return;
      events.push(item.event);
      const outcome = deliveredTurnOutcome(events, messageId);
      if (outcome === undefined) return;
      controller.abort();
      resolve(outcome);
    }, controller.signal).then(
      () => {
        // 流在没有结局时正常结束，也按跟随中断处理，调用方不会一直挂着
        if (!controller.signal.aborted) reject(new Error("session.follow ended without outcome"));
      },
      (error: unknown) => {
        if (!controller.signal.aborted) reject(error);
      },
    );
  });
}
