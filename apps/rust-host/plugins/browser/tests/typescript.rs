//! 界面用的边界类型（Agent 浏览器的调用帧、执行结果、权限请求与答复、「总是允许的网站」）由这里生成，见
//! `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript, ts_config};
use ftai_plugin_browser::permissions::{
    BrowserPermissionAsk, BrowserPermissionGrant, PermissionResult,
};
use ftai_plugin_browser::result::{BrowserToolOutcome, definitions};
use ftai_plugin_browser::sites::BrowserSitePermission;
use ftai_plugin_browser::{BrowserServeFrame, BrowserToolName};
use ts_rs::TS;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-browser",
        "packages/client/app/src/client/types/host/browser.ts",
        TypeModule::default()
            .add::<BrowserServeFrame>()
            .add::<BrowserToolOutcome>()
            .add::<BrowserPermissionAsk>()
            .add::<PermissionResult>()
            .add::<BrowserPermissionGrant>()
            .add::<BrowserSitePermission>(),
    );
}

/// 界面按 `BrowserToolName` 分派调用：它的取值必须就是 browser.json 声明的工具名（扩展开关打开那一档最全），顺序也相同。
#[test]
fn tool_names_are_the_declared_tools() {
    let declared: Vec<String> = definitions()
        .tools
        .chrome
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    let generated: Vec<String> = BrowserToolName::inline(&ts_config())
        .split(" | ")
        .map(|name| name.trim_matches('"').to_owned())
        .collect();
    assert_eq!(generated, declared);
}
