//! Rust 宿主可执行文件入口。具体运行逻辑在 `ftai_host::run_cli`，便于下游发行版复用并注入扩展插件。

fn main() {
    ftai_host::run_cli(ftai_host::default_extensions());
}
