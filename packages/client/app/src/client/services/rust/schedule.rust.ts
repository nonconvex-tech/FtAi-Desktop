/**
 * 已安排的任务：Rust 宿主的核心插件 schedule（宿主协议 `ftaiSchedule.*`，apps/rust-host/plugins/schedule）。参数是 0.12 的
 * 请求对象，返回值同 0.12（被拒绝时是带 `code` 的结果，不是失败）；0.12 的 `schedule/changed` 事件改成流 `changes`。
 * 宿主协议本身的失败（连接断开、插件不持有任务）抛 `RustHostError`。
 */
import type {
  ScheduleCatalogEntry,
  ScheduleCreateTaskRequest,
  ScheduleCreateTaskResult,
  ScheduleDeleteResult,
  ScheduleDeliveryHistoryRequest,
  ScheduleDeliveryHistoryResult,
  SchedulePauseResult,
  ScheduleSuggestion,
  ScheduleSuggestRequest,
  ScheduleTaskRequest,
  ScheduleTransferRequest,
  ScheduleTransferResult,
  ScheduleTriggerResult,
  ScheduleUpdateRequest,
  ScheduleUpdateResult,
} from "@/types/host/schedule";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiSchedule = {
  catalog: (): Promise<ScheduleCatalogEntry[]> => rustRequest("ftaiSchedule.catalog"),
  create: (request: ScheduleCreateTaskRequest): Promise<ScheduleCreateTaskResult> => rustRequest("ftaiSchedule.create", request),
  update: (request: ScheduleUpdateRequest): Promise<ScheduleUpdateResult> => rustRequest("ftaiSchedule.update", request),
  pause: (request: ScheduleTaskRequest): Promise<SchedulePauseResult> => rustRequest("ftaiSchedule.pause", request),
  resume: (request: ScheduleTaskRequest): Promise<SchedulePauseResult> => rustRequest("ftaiSchedule.resume", request),
  trigger: (request: ScheduleTaskRequest): Promise<ScheduleTriggerResult> => rustRequest("ftaiSchedule.trigger", request),
  delete: (request: ScheduleTaskRequest): Promise<ScheduleDeleteResult> => rustRequest("ftaiSchedule.delete", request),
  transfer: (request: ScheduleTransferRequest): Promise<ScheduleTransferResult> => rustRequest("ftaiSchedule.transfer", request),
  history: (request: ScheduleDeliveryHistoryRequest): Promise<ScheduleDeliveryHistoryResult> =>
    rustRequest("ftaiSchedule.history", request),
  suggest: (request: ScheduleSuggestRequest): Promise<ScheduleSuggestion[] | null> => rustRequest("ftaiSchedule.suggest", request),
};

/** 常驻订阅任务的变化：订阅时（含宿主重启后重订）先推一次，之后每次改动推一次。返回停止订阅。 */
export function watchScheduleChanges(onChange: () => void): () => void {
  return rustWatch("ftaiSchedule.changes", null, onChange);
}
