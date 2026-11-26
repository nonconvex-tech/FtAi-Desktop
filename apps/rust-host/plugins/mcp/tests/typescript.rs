//! 界面用的边界类型（设置页与对话里的 MCP、MCP App）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_mcp::app::{McpAppResource, McpAppResultMeta, McpAppToolResult};
use ftai_plugin_mcp::config::McpServerConfigInput;
use ftai_plugin_mcp::types::{
    McpApprovalScope, McpEvent, McpLoginStart, McpResourceList, McpServerEntry,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-mcp",
        "packages/client/app/src/client/types/host/mcp.ts",
        TypeModule::default()
            .add::<McpServerEntry>()
            .add::<McpServerConfigInput>()
            .add::<McpResourceList>()
            .add::<McpLoginStart>()
            .add::<McpEvent>()
            .add::<McpApprovalScope>()
            .add::<McpAppResource>()
            .add::<McpAppToolResult>()
            .add::<McpAppResultMeta>(),
    );
}
