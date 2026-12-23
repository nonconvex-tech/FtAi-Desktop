//! OpenAI 模型的默认回复长度。
//!
//! 请求不带 `verbosity` 时服务端按 `medium` 回复，GPT 的回答明显偏长；Codex 对这些模型用的是 `low`，这里相同。只给确认
//! 支持的线路用（FtAi 账号、托管路由与 OpenAI 官方地址），第三方服务由用户自己选。

use ftai_ext::Verbosity;

/// 名字里带这些段的不是通用对话模型，或没有确认过接受 `low`，不带。
const EXCLUDED: [&str; 7] = [
    "codex",
    "chat",
    "image",
    "audio",
    "realtime",
    "transcribe",
    "search",
];

/// 模型默认用的长度；不是 GPT-5、GPT-6 系列时为 None（不发这个参数）。`id` 可以带路由前缀，如
/// `managed-ext/openai/gpt-6.3-astra`。没出过的代次不猜，确认支持后再加。
pub fn default_verbosity(id: &str) -> Option<Verbosity> {
    let id = id.to_ascii_lowercase();
    let name = id.rsplit('/').next()?.trim_start_matches('~');
    let mut parts = name.strip_prefix("gpt-")?.split('-');
    let major = parts.next()?.split('.').next()?;
    (matches!(major, "5" | "6") && !parts.any(|part| EXCLUDED.contains(&part)))
        .then_some(Verbosity::Low)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_gpt_5_and_6_text_models_default_to_low() {
        for id in [
            "gpt-5",
            "gpt-5-mini",
            "gpt-5.6-terra",
            "GPT-6.3-astra",
            "~openai/gpt-6-luna",
            "managed-ext/openai/gpt-6.3-astra",
        ] {
            assert_eq!(default_verbosity(id), Some(Verbosity::Low), "{id}");
        }
        for id in [
            "gpt-4.1",
            "gpt-50",
            "gpt-7",
            "gpt-oss-120b",
            "gpt-5.1-codex",
            "gpt-5-chat-latest",
            "gpt-6-image",
            "openai/o3",
            "deepseek/deepseek-v4.1-flash",
            "not-gpt-6",
        ] {
            assert_eq!(default_verbosity(id), None, "{id}");
        }
    }
}
