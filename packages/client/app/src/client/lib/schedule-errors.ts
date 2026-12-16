/**
 * 已安排操作失败时给用户看的文案键。宿主按稳定错误码拒绝（见 services/schedule.service.ts 的 ScheduleError），
 * 这里只读错误上的 `code`，不认识的一律是「操作失败」。
 */
const MESSAGE_KEYS = {
  not_future: "automations.errors.notFuture",
  invalid_rule: "automations.errors.invalidSchedule",
  invalid_time_zone: "automations.errors.invalidSchedule",
  time_out_of_range: "automations.errors.invalidSchedule",
  frequency_too_high: "automations.errors.invalidSchedule",
  invalid_prompt: "automations.errors.invalidContent",
  subagent_session: "automations.errors.targetRefused",
  schedule_not_found: "automations.errors.notFound",
  schedule_ended: "automations.errors.ended",
  schedule_conflict: "automations.errors.conflict",
  model_unavailable: "automations.errors.modelUnavailable",
} as const;

type ScheduleErrorCode = keyof typeof MESSAGE_KEYS | "setup_message_not_sent";

/** 应用自己判定的失败（不经宿主）：带上稳定错误码，与宿主的拒绝一样经 `scheduleErrorKey` 出文案，消息只进日志。 */
export class ScheduleFailure extends Error {
  /** `setup_message_not_sent`：引导或手动创建的首条消息没发出去，没有专门文案，显示「操作失败」。 */
  constructor(readonly code: ScheduleErrorCode) {
    super(code);
    this.name = "ScheduleFailure";
  }
}

export function scheduleErrorKey(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  // 只认表里自己的键，`constructor` 这类原型上的名字不算。
  if (typeof code === "string" && Object.prototype.hasOwnProperty.call(MESSAGE_KEYS, code)) return MESSAGE_KEYS[code as keyof typeof MESSAGE_KEYS];
  return "automations.errors.actionFailed";
}
