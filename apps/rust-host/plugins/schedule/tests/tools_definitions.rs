//! 核对公开给模型的工具定义（含键顺序）。夹具 `fixtures/tools.json` 起初是 0.12 交给模型的定义，之后只随确认过的改动更新
//! （另开运行会话的两个参数）。

use ftai_plugin_schedule::tools::definitions;
use serde_json::Value;

#[test]
fn names_descriptions_and_parameter_schemas_match_the_fixture() {
    let expected: Vec<Value> = serde_json::from_str(include_str!("fixtures/tools.json")).unwrap();
    let actual = definitions();
    assert_eq!(actual.len(), expected.len());
    for (tool, expected) in actual.iter().zip(&expected) {
        assert_eq!(tool.name, expected["name"]);
        assert_eq!(tool.description, expected["description"], "{}", tool.name);
        assert_eq!(
            tool.parameters.to_string(),
            expected["parameters"].to_string(),
            "{}",
            tool.name
        );
    }
}
