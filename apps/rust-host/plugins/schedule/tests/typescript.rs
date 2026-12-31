//! 界面用的边界类型（「已安排」）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_schedule::rules::ScheduleRecord;
use ftai_plugin_schedule::store::Delivery;
use ftai_plugin_schedule::suggestions::{ScheduleSuggestRequest, ScheduleSuggestion};
use ftai_plugin_schedule::types::{
    ScheduleCatalogEntry, ScheduleCreateRequest, ScheduleCreateTaskRequest,
    ScheduleCreateTaskResult, ScheduleDeleteResult, ScheduleDeliveryHistoryRequest,
    ScheduleDeliveryHistoryResult, ScheduleMissCode, SchedulePauseResult, ScheduleTaskRequest,
    ScheduleTimingChange, ScheduleToolError, ScheduleTransferRequest, ScheduleTransferResult,
    ScheduleTriggerResult, ScheduleUpdateRequest, ScheduleUpdateResult,
};

/// `ctx.schedule` 的类型（扩展点表所在的 crate 不依赖本插件，表里是 JSON）：取自这些边界类型，不手抄。
#[test]
fn generated_sdk_typescript_is_current() {
    check_typescript(
        "ftai-plugin-schedule",
        "packages/plugin-host-api/src/schedule-types.ts",
        TypeModule::default()
            .add::<ScheduleRecord>()
            .add::<ScheduleCatalogEntry>()
            .add::<Delivery>()
            .add::<ScheduleTimingChange>()
            .add::<ScheduleToolError>()
            .add::<ScheduleMissCode>()
            .add::<ScheduleTaskRequest>()
            .add::<ScheduleCreateRequest>()
            .add::<ScheduleUpdateRequest>()
            .add::<ScheduleUpdateResult>()
            .add::<ScheduleDeleteResult>()
            .add::<ScheduleDeliveryHistoryRequest>()
            .add::<ScheduleDeliveryHistoryResult>(),
    );
}

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-schedule",
        "packages/client/app/src/client/types/host/schedule.ts",
        TypeModule::default()
            .add::<ScheduleRecord>()
            .add::<ScheduleCatalogEntry>()
            .add::<Delivery>()
            .add::<ScheduleTimingChange>()
            .add::<ScheduleToolError>()
            .add::<ScheduleMissCode>()
            .add::<ScheduleTaskRequest>()
            .add::<ScheduleCreateRequest>()
            .add::<ScheduleCreateTaskRequest>()
            .add::<ScheduleCreateTaskResult>()
            .add::<ScheduleUpdateRequest>()
            .add::<ScheduleUpdateResult>()
            .add::<SchedulePauseResult>()
            .add::<ScheduleTriggerResult>()
            .add::<ScheduleDeleteResult>()
            .add::<ScheduleTransferRequest>()
            .add::<ScheduleTransferResult>()
            .add::<ScheduleDeliveryHistoryRequest>()
            .add::<ScheduleDeliveryHistoryResult>()
            .add::<ScheduleSuggestRequest>()
            .add::<ScheduleSuggestion>(),
    );
}
