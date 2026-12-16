//! Git 署名既会交给模型，也可能出现在公开仓库里。目录显示名和路由 ID 都可能是用户自定义内容，
//! 只从完整匹配的公开型号重建名称，不照抄别名、部署路径或模型自己猜的名字。

use std::sync::LazyLock;

use ftai_agent::registry::Assemble;
use ftai_agent::remote::ENGINE;
use ftai_framework::Context;
use regex::Regex;

const EMAIL: &str = "<no-reply@ftai.chat>";
const LEGACY_EMAIL: &str = "<noreply@ftai.chat>";

fn public_name(value: &str) -> Option<String> {
    static GPT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^gpt[- ]([0-9]{1,2}(?:\.[0-9]{1,2})?o?)(?:[- ](astra|mini|nano|pro|codex))?(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$").unwrap()
    });
    static CLAUDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^claude[- ](opus|sonnet|haiku)[- ]([0-9]{1,2})(?:[.-]([0-9]{1,2}))?(?:-[0-9]{8})?$",
        )
        .unwrap()
    });
    static DEEPSEEK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^deepseek(?:[- ]([vr][0-9]{1,2}(?:\.[0-9]{1,2})?))?(?:[- ](flash|pro))?$")
            .unwrap()
    });
    // 其余常见型号只接受目录中的规范写法，不把任意英文短句当作显示名。
    static DISPLAY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:Gemini |Grok |Kimi K|GLM-|MiniMax[- ]M|Qwen ?)[0-9]{1,2}(?:\.[0-9]{1,2})?(?:[- ](?:Flash|Pro|Max|Plus|Ultra|Coder))?$").unwrap()
    });

    let value = value.trim_matches(' ');
    if DISPLAY.is_match(value) {
        return Some(value.to_owned());
    }
    let lower = value.to_ascii_lowercase();
    if let Some(parts) = GPT.captures(&lower) {
        let suffix = match parts.get(2).map(|m| m.as_str()) {
            Some("astra") => " Astra",
            Some("codex") => " Codex",
            Some("mini") => " mini",
            Some("nano") => " nano",
            Some("pro") => " Pro",
            _ => "",
        };
        return Some(format!("GPT-{}{suffix}", &parts[1]));
    }
    if let Some(parts) = CLAUDE.captures(&lower) {
        let family = match &parts[1] {
            "opus" => "Opus",
            "sonnet" => "Sonnet",
            _ => "Haiku",
        };
        let mut name = format!("Claude {family} {}", &parts[2]);
        if let Some(minor) = parts.get(3) {
            name.push('.');
            name.push_str(minor.as_str());
        }
        return Some(name);
    }
    let parts = DEEPSEEK.captures(&lower)?;
    let mut name = String::from("DeepSeek");
    if let Some(version) = parts.get(1) {
        name.push(' ');
        name.push_str(&version.as_str().to_ascii_uppercase());
    }
    if let Some(tier) = parts.get(2) {
        name.push_str(if tier.as_str() == "flash" {
            " Flash"
        } else {
            " Pro"
        });
    }
    (name != "DeepSeek").then_some(name)
}

/// 优先采用目录给出的显示名；兼容只提供 ID 的路由，如 provider/vendor/claude-opus-5-5。
fn model_name(display: &str, id: &str) -> Option<String> {
    public_name(display).or_else(|| public_name(id.rsplit('/').next()?))
}

/// 切换模型的第一步，上次请求头仍指向旧模型。用这一步的选择，包含子 Agent 与规划/执行模型的切换。
pub(super) fn upcoming_name(ctx: &Context, input: &Assemble<'_>) -> Option<String> {
    let engine = ctx.get(ENGINE)?;
    let selected = engine.upcoming_model(input.events)?;
    let display = engine
        .generator()
        .model_info(&selected.provider, &selected.model)
        .map(|info| info.name)
        .unwrap_or_default();
    model_name(&display, &selected.model)
}

fn trailer(model: Option<&str>) -> String {
    let suffix = model.map(|name| format!(" and {name}")).unwrap_or_default();
    format!("Co-Authored-By: FtAi Desktop{suffix} {EMAIL}")
}

/// 直接提交没有模型上下文。按邮箱识别已经带模型名的署名，不额外补一条应用署名。
pub(super) fn missing_trailer(message: &str) -> Option<String> {
    let present = message.lines().any(|line| {
        line.split_once(':').is_some_and(|(key, author)| {
            if !key.trim().eq_ignore_ascii_case("Co-Authored-By") {
                return false;
            }
            let author = author.trim_end().to_ascii_lowercase();
            author.ends_with(EMAIL) || author.ends_with(LEGACY_EMAIL)
        })
    });
    (!present).then(|| trailer(None))
}

/// 运行环境快照变化才追加消息。显式关闭可覆盖同一会话历史中的旧指令。
pub(super) fn instructions(enabled: bool, model: Option<&str>) -> String {
    if !enabled {
        return "Git commit attribution is off. Do not add an FtAi co-author trailer.".into();
    }
    format!(
        "When creating or amending a Git commit, including via tools, use exactly one FtAi trailer (prefer `git commit --trailer`):\n{}\nKeep other trailers and a blank line before the trailer block. Never amend solely for attribution.",
        trailer(model)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_catalog_name_then_recognizable_ids_without_provider_or_snapshot() {
        for (display, id, expected) in [
            ("GPT-6.3 Astra", "deployment-1", "GPT-6.3 Astra"),
            ("", "vendor/gpt-6.3-astra", "GPT-6.3 Astra"),
            ("Claude Opus 5.5", "alias", "Claude Opus 5.5"),
            ("", "vendor/claude-opus-5-5-20261201", "Claude Opus 5.5"),
            ("DeepSeek Flash", "deepseek-v4.1-flash", "DeepSeek Flash"),
            (
                "",
                "vendor/deepseek/deepseek-v4.1-flash",
                "DeepSeek V4.1 Flash",
            ),
            ("Gemini 3 Pro", "private", "Gemini 3 Pro"),
        ] {
            let name = model_name(display, id);
            assert_eq!(name.as_deref(), Some(expected));
            assert_eq!(
                trailer(name.as_deref()),
                format!("Co-Authored-By: FtAi Desktop and {expected} <no-reply@ftai.chat>")
            );
        }
    }

    #[test]
    fn rejects_aliases_unrecognized_suffixes_and_extra_lines() {
        for raw in [
            "",
            "Auto",
            "Private Deployment",
            "gpt-6.3-private",
            "Claude Opus 5.5\nSigned-off-by: X",
            "DeepSeek Flash <extra@example.org>",
            "GPT-6.3 `command`",
            "DeepSeek",
        ] {
            assert_eq!(model_name(raw, raw), None);
        }
        assert_eq!(
            trailer(None),
            "Co-Authored-By: FtAi Desktop <no-reply@ftai.chat>"
        );
    }

    #[test]
    fn recognizes_the_same_author_across_models_and_keeps_other_authors() {
        assert_eq!(missing_trailer(&trailer(Some("GPT-6.3 Astra"))), None);
        assert_eq!(
            missing_trailer(
                "fix\r\n\r\nCo-authored-by: FtAi Desktop and Claude Opus 5.5 <NOREPLY@FTAI.CHAT>  \r\nSigned-off-by: A <a@example.org>"
            ),
            None
        );
        assert_eq!(
            missing_trailer("fix\n\nCo-Authored-By: A <a@example.org>"),
            Some(trailer(None))
        );
    }
}
