use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_chatgpt::{Account, AccountState, Issue, Model, Status};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-chatgpt",
        "packages/plugins/chatgpt/src/client/host-types.ts",
        TypeModule::default()
            .add::<Issue>()
            .add::<AccountState>()
            .add::<Account>()
            .add::<Model>()
            .add::<Status>(),
    );
}
