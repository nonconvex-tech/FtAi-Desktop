//! 能力包自带的服务器，照 0.12 的 tests/packs.test.ts：配置的整理（又翻译自旧版 `plugin_config.rs` 的用例）、覆盖项的叠加，
//! 以及服务层的登记、同名遮蔽、开关与审批的存放、卸载。

use std::path::Path;

use ftai_plugin_mcp::pack::pack_server_config;
use serde_json::{Value, json};

#[test]
fn pack_configs_drop_type_resolve_relative_cwd_and_rename_oauth_client_id() {
    let root = Path::new("/packs/demo");
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "type": "stdio", "command": "node", "args": ["server.mjs"], "cwd": "./servers/a" }),
                root
            )
            .unwrap()
        ),
        json!({ "command": "node", "args": ["server.mjs"], "cwd": root.join("servers/a") })
    );
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "type": "http", "url": "https://example.com/mcp", "oauth": { "clientId": "id", "callbackPort": 9000 } }),
                Path::new("/p")
            )
            .unwrap()
        ),
        json!({ "url": "https://example.com/mcp", "oauth": { "client_id": "id" } })
    );
    assert_eq!(
        Value::Object(
            pack_server_config(
                &json!({ "url": "https://example.com/mcp", "oauth": { "callbackPort": 9000 } }),
                Path::new("/p")
            )
            .unwrap()
        ),
        json!({ "url": "https://example.com/mcp" })
    );
}
