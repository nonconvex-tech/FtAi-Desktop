//! 界面用的边界类型（模型目录、命令表）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_agent::models::ModelCatalog;
use ftai_agent::session_search::SessionSearchResult;
use ftai_ext::{
    AgentPresetRoster, CommandDescriptor, CommandExecution, TypeModule, check_typescript,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-agent",
        "packages/client/app/src/client/types/host/models.ts",
        TypeModule::default().add::<ModelCatalog>(),
    );
}

#[test]
fn generated_command_types_are_current() {
    check_typescript(
        "ftai-agent",
        "packages/client/app/src/client/types/host/commands.ts",
        TypeModule::default()
            .add::<CommandDescriptor>()
            .add::<CommandExecution>(),
    );
}

#[test]
fn generated_agent_preset_types_are_current() {
    check_typescript(
        "ftai-agent",
        "packages/client/app/src/client/types/host/agent-presets.ts",
        TypeModule::default().add::<AgentPresetRoster>(),
    );
}

#[test]
fn generated_session_search_types_are_current() {
    check_typescript(
        "ftai-agent",
        "packages/client/app/src/client/types/host/session-search.ts",
        TypeModule::default().add::<SessionSearchResult>(),
    );
}
