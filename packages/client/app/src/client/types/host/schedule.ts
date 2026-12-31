// 由 Rust 宿主 ftai-plugin-schedule 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-schedule --test typescript

/**
 * 一个任务的记录。`scheduledAt` 是下一次（重复任务是最早还没投递的那次）的 UTC 时刻。
 */
export type ScheduleRecord = { id: string, 
/**
 * 任务名：trim 过、非空、不超过 120 个字符。
 */
title: string, prompt: string, 
/**
 * 四位年份的 RFC 3339 UTC 时刻（三位毫秒）。
 */
scheduledAt: string, } & ({ "kind": "after", afterSeconds: number, } | { "kind": "at" } | { "kind": "every", everySeconds: number, } | { "kind": "daily", time: string, timeZone: string, } | { "kind": "weekly", time: string, timeZone: string, weekdays: Array<number>, } | { "kind": "cron", expression: string, timeZone: string, }) & { newChatPerRun?: boolean, archiveSuccessfulRuns?: boolean, };

/**
 * 界面的目录里的一项：记录加上绑定的会话、状态与最后一次投递。
 */
export type ScheduleCatalogEntry = { 
/**
 * 到点时投递到的会话。
 */
sessionId: string, status: ScheduleTaskStatus, 
/**
 * 最近一次被会话落盘确认的投递；还没投递过时没有。
 */
lastDelivery?: ScheduleDeliveryReceipt, id: string, 
/**
 * 任务名：trim 过、非空、不超过 120 个字符。
 */
title: string, prompt: string, 
/**
 * 四位年份的 RFC 3339 UTC 时刻（三位毫秒）。
 */
scheduledAt: string, } & ({ "kind": "after", afterSeconds: number, } | { "kind": "at" } | { "kind": "every", everySeconds: number, } | { "kind": "daily", time: string, timeZone: string, } | { "kind": "weekly", time: string, timeZone: string, weekdays: Array<number>, } | { "kind": "cron", expression: string, timeZone: string, }) & { newChatPerRun?: boolean, archiveSuccessfulRuns?: boolean, };

/**
 * 一次投递的回执：投的是哪一次、什么时候投进会话、消息 id（同一批一起到期的重复任务共用一条消息）。
 */
export type ScheduleDeliveryReceipt = { scheduledAt: string, deliveredAt: string, messageId: string, 
/**
 * 只有另开会话的投递才有；否则投进主会话。
 */
sessionId?: string, };

/**
 * 任务的状态：`active` 按时投递，`paused` 由用户暂停（不投递、不参与定时），`inactive` 已经结束（一次性任务投递之后，
 * 或重复任务没有可表示的下一次）。
 */
export type ScheduleTaskStatus = "active" | "paused" | "inactive";

/**
 * 发送记录里的一条：回执加上当时发出的指令（旧数据只记了回执，没有指令）。
 */
export type ScheduleDeliveryRecord = { prompt?: string, scheduledAt: string, deliveredAt: string, messageId: string, 
/**
 * 只有另开会话的投递才有；否则投进主会话。
 */
sessionId?: string, };

/**
 * 只改时间：种类可以与原来的不同，一次性的时刻用 `at`。
 */
export type ScheduleTimingChange = { "kind": "at", at: AtInput, } | { "kind": "every", every_seconds: number, } | { "kind": "daily", daily: DailyInput, } | { "kind": "weekly", weekly: WeeklyInput, } | { "kind": "cron", cron: CronInput, };

/**
 * 一次性的时刻：带偏移的 RFC 3339 字符串，或本地日历时刻。
 */
export type AtInput = string | LocalAtInput;

/**
 * `at` 的本地日历写法。
 */
export type LocalAtInput = { 
/**
 * 四位年份的 ISO 日期。
 */
date: string, 
/**
 * 本地钟点 `HH:mm:ss`，可带一到三位小数。
 */
time: string, 
/**
 * `UTC` 或 IANA 的 Area/Location 时区名。
 */
time_zone: string, };

/**
 * 五段 cron（分 时 日 月 星期），在给出的时区里算。
 */
export type CronInput = { expression: string, 
/**
 * `UTC` 或 IANA 的 Area/Location 时区名。
 */
time_zone: string, };

/**
 * 每天的本地钟点。
 */
export type DailyInput = { 
/**
 * 本地钟点 `HH:mm:ss`，可带一到三位小数。
 */
time: string, 
/**
 * `UTC` 或 IANA 的 Area/Location 时区名。
 */
time_zone: string, };

/**
 * 每周的本地钟点与星期。
 */
export type WeeklyInput = { 
/**
 * 本地钟点 `HH:mm:ss`，可带一到三位小数。
 */
time: string, 
/**
 * `UTC` 或 IANA 的 Area/Location 时区名。
 */
time_zone: string, 
/**
 * 非空的 ISO 星期集合，周一 1 到周日 7，不重复。
 */
weekdays: Array<number>, };

/**
 * 输入不合规时的错误值，与模型工具返回的同一套：`invalid_prompt`、`invalid_selector`、`invalid_rule`、
 * `invalid_time_zone`、`not_future`、`time_out_of_range`、`frequency_too_high`、`subagent_session`。
 */
export type ScheduleToolError = { code: string, 
/**
 * 英文说明（同 0.12），界面按 `code` 翻译。
 */
message: string, };

/**
 * 没做成的原因：找不到这个任务（或它不属于这个会话）、任务已结束、调用方看到的记录已经不是现在的、翻页的游标
 * 找不到了，或者任务会话选中的模型在当前账号下不可用。
 */
export type ScheduleMissCode = "schedule_not_found" | "schedule_ended" | "schedule_conflict" | "delivery_cursor_not_found" | "model_unavailable";

/**
 * 定位一个任务：任务 id 与它绑定的会话（宿主按两者一起核对）。暂停、恢复、立即运行与删除用它。
 */
export type ScheduleTaskRequest = { sessionId: string, id: string, };

/**
 * 建任务的名字、指令与恰好一种规则（模型工具 `schedule_create` 的参数）。
 */
export type ScheduleCreateRequest = { new_chat_per_run?: boolean, archive_successful_runs?: boolean, 
/**
 * 到点时的提醒内容，trim 之后非空。
 */
prompt: string, 
/**
 * 任务名：trim 之后非空，不超过 120 个字符。
 */
title: string, 
/**
 * 一次性：从现在起的秒数。
 */
after_seconds?: number | null, 
/**
 * 一次性：指定的时刻。
 */
at?: AtInput | null, 
/**
 * 重复：固定间隔的秒数。
 */
every_seconds?: number | null, daily?: DailyInput | null, weekly?: WeeklyInput | null, cron?: CronInput | null, };

/**
 * 界面建任务：模型工具的创建参数加上到点时投递到的会话。
 */
export type ScheduleCreateTaskRequest = { sessionId: string, 
/**
 * 名字是界面的占位：会话第一次由模型起好标题时，任务名改用这个标题。
 */
titleFromChat?: boolean, new_chat_per_run?: boolean, archive_successful_runs?: boolean, 
/**
 * 到点时的提醒内容，trim 之后非空。
 */
prompt: string, 
/**
 * 任务名：trim 之后非空，不超过 120 个字符。
 */
title: string, 
/**
 * 一次性：从现在起的秒数。
 */
after_seconds?: number | null, 
/**
 * 一次性：指定的时刻。
 */
at?: AtInput | null, 
/**
 * 重复：固定间隔的秒数。
 */
every_seconds?: number | null, daily?: DailyInput | null, weekly?: WeeklyInput | null, cron?: CronInput | null, };

/**
 * 建好的任务，或输入不合规时的错误。
 */
export type ScheduleCreateTaskResult = { record: ScheduleRecord, } | ScheduleToolError;

/**
 * 先核对再修改：给出的名字、指令与时间替换原来的，没给的不变。
 */
export type ScheduleUpdateRequest = { newChatPerRun?: boolean, archiveSuccessfulRuns?: boolean, sessionId: string, id: string, 
/**
 * 打开编辑时看到的整份记录（含已定的下一次）。
 */
expected: ScheduleRecord, 
/**
 * 新的时间；没给时保留已定的下一次。
 */
change?: ScheduleTimingChange | null, 
/**
 * 新的任务名（trim 之后非空，不超过 120 个字符）；没给时不变。
 */
title?: string | null, 
/**
 * 新的指令（trim 之后非空）；没给时不变。
 */
prompt?: string | null, };

/**
 * 修改的结果。
 */
export type ScheduleUpdateResult = { id: string, updated: boolean, record: ScheduleRecord, } | { id: string, updated: boolean, code: ScheduleMissCode, } | ScheduleToolError;

/**
 * 暂停或恢复的结果。
 */
export type SchedulePauseResult = { id: string, status: ScheduleTaskStatus, record: ScheduleRecord, } | ScheduleMiss | ScheduleToolError;

/**
 * 没做成，任务不变。
 */
export type ScheduleMiss = { id: string, code: ScheduleMissCode, };

/**
 * 立即运行的结果。
 */
export type ScheduleTriggerResult = { id: string, delivered: boolean, } | ScheduleMiss;

/**
 * 删除的结果：删掉了，或者找不到（`deleted` 为 false 时带 `code`）。
 */
export type ScheduleDeleteResult = { id: string, deleted: boolean, code?: ScheduleMissCode, };

/**
 * 把一个会话的全部任务转给另一个会话（编辑重发时新会话接替旧会话）。
 */
export type ScheduleTransferRequest = { fromSessionId: string, toSessionId: string, };

/**
 * 转过去的任务数，或目标会话收不到投递时的拒绝（`subagent_session`）。
 */
export type ScheduleTransferResult = { moved: number, } | ScheduleToolError;

/**
 * 发送记录的一页（从新到旧）。
 */
export type ScheduleDeliveryHistoryRequest = { sessionId: string, id: string, 
/**
 * 一页的条数：1 到 100 的安全整数。
 */
limit: number, 
/**
 * 上一页最后一条的消息 id（这一页不含它）；没给时从最新的开始。
 */
before?: string | null, };

/**
 * 发送记录的一页，或找不到任务、找不到游标。
 */
export type ScheduleDeliveryHistoryResult = ScheduleDeliveryHistoryPage | ScheduleMiss;

/**
 * 发送记录的一页，从新到旧。
 */
export type ScheduleDeliveryHistoryPage = { id: string, records: Array<ScheduleDeliveryRecord>, 
/**
 * 更早的记录可能看不到了（旧数据只有最后一次，或者被裁掉过）；缺的回执不会补出来。
 */
earlierRecordsUnavailable: boolean, 
/**
 * 追加时裁掉过记录才为 true；旧数据里没有这项时为 false。
 */
earlierRecordsPruned: boolean, 
/**
 * 宿主现在的保留设置（追加发送记录时按它裁剪）。
 */
retention: DeliveryRetentionBounds, 
/**
 * 这一页最早一条的消息 id，只在还有更早的记录时给出；作为下一页的 `before`。
 */
nextBefore?: string, };

/**
 * 发送记录的保留：天数窗口（从追加的这次投递往回算）与每个任务的条数上限（留最新的）。
 */
export type DeliveryRetentionBounds = { days: number, records: number, };

/**
 * 生成推荐：用哪个模型、哪种语言，以及依据的对话（新的在前）与记忆目录（每条一行）。
 */
export type ScheduleSuggestRequest = { provider: string, model: string, locale: "zh-CN" | "en-US", chats: Array<ScheduleSuggestChat>, memories: Array<string>, };

/**
 * 一条对话：只有标题、日期与所属项目名。
 */
export type ScheduleSuggestChat = { sessionId: string, title: string, 
/**
 * 本地日期，写成模型好读的样子（`2026-12-30 Wed`）。
 */
date: string, project?: string, };

/**
 * 一条推荐，用来预填新建任务的表单。
 */
export type ScheduleSuggestion = { title: string, description: string, 
/**
 * 任务内容。
 */
content: string, schedule: SuggestedSchedule, 
/**
 * 任务要读哪个项目的文件：对话里出现过的项目名；不需要项目时没有。
 */
project?: string, };

/**
 * 推荐的运行时间，取值与界面表单一致。
 */
export type SuggestedSchedule = { repeat: SuggestedRepeat, 
/**
 * 本地钟点 `HH:mm`，15 分钟一档。
 */
time: string, 
/**
 * 周一 1 到周日 7；只有每周的才有。
 */
weekdays?: Array<number>, };

export type SuggestedRepeat = "daily" | "weekdays" | "weekly";
