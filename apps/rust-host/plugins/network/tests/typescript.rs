//! 界面用的边界类型（设置页「网络」）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_network::types::{ProbeResult, ProxyConfigInput, ProxyConfigView};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-network",
        "packages/client/app/src/client/types/host/network.ts",
        TypeModule::default()
            .add::<ProxyConfigInput>()
            .add::<ProxyConfigView>()
            .add::<ProbeResult>(),
    );
}
