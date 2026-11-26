//! 旧版数据的读法（同 0.12 导入器的 `src/legacy/`）：rollout 回放、旧界面的消息、侧栏列表与旧配置。只解析，不写任何东西。

pub mod automations;
pub mod config_toml;
pub mod credential_files;
pub mod goals;
pub mod interruption;
pub mod js;
pub mod message_merge;
pub mod models_file;
pub mod path_uri;
pub mod rollout;
pub mod session_history;
pub mod session_list;
pub mod shlex;
pub mod thread_history;
pub mod turn_changes;
pub mod turn_messages;
