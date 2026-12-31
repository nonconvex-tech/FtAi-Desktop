//! 个性化推荐：按用户最近对话的标题、个人记忆的目录与已有任务，让模型一次给出最多 3 条可以直接新建的任务。
//! 对话与记忆由界面整理好交来（只有标题，不含对话内容）；这里补上可用的能力、去掉定时运行的对话，并丢掉不合格的条目。
//! 什么时候生成、结果存在哪里归界面。

use std::collections::BTreeSet;
use std::time::Duration;

use ftai_agent::generate::Generator;
use ftai_ext::{GenerateRequest, RequestMessage, UserContent};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::rules::MAX_TITLE_LENGTH;

const MAX_SUGGESTIONS: usize = 3;
/// 最多依据最近多少个对话。
pub(crate) const MAX_CHATS: usize = 40;
/// 推理与正文合计；给足余量，截断的 JSON 整次作废。
const MAX_OUTPUT_TOKENS: u32 = 8_000;
const TIMEOUT: Duration = Duration::from_secs(90);

/// 一条对话：只有标题、日期与所属项目名。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSuggestChat {
    pub session_id: String,
    pub title: String,
    /// 本地日期，写成模型好读的样子（`2026-12-30 Wed`）。
    pub date: String,
    #[ts(optional)]
    pub project: Option<String>,
}

/// 生成推荐：用哪个模型、哪种语言，以及依据的对话（新的在前）与记忆目录（每条一行）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSuggestRequest {
    pub provider: String,
    pub model: String,
    #[ts(type = "\"zh-CN\" | \"en-US\"")]
    pub locale: String,
    pub chats: Vec<ScheduleSuggestChat>,
    pub memories: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SuggestedRepeat {
    Daily,
    Weekdays,
    Weekly,
}

/// 推荐的运行时间，取值与界面表单一致。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SuggestedSchedule {
    pub repeat: SuggestedRepeat,
    /// 本地钟点 `HH:mm`，15 分钟一档。
    pub time: String,
    /// 周一 1 到周日 7；只有每周的才有。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub weekdays: Option<Vec<u8>>,
}

/// 一条推荐，用来预填新建任务的表单。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScheduleSuggestion {
    pub title: String,
    pub description: String,
    /// 任务内容。
    pub content: String,
    pub schedule: SuggestedSchedule,
    /// 任务要读哪个项目的文件：对话里出现过的项目名；不需要项目时没有。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<String>,
}

const INSTRUCTIONS: &str = r#"Do not call any tools; answer with text only.

You suggest scheduled tasks for a desktop AI assistant. A scheduled task sends a prompt to the assistant at a set time and it works on it alone, starting from an empty chat. Based on the user's recent chats and saved memories below, suggest at most 3 tasks this user would really want to run regularly.

Rules:
- Look for things the user keeps an eye on or does again and again: messages, news, markets, reports, project progress. One chat is enough if the thing itself changes over time, such as checking today's messages or a stock. Judge by what the user wanted to know or get done, not by a word that merely appears in a title.
- Put the best-supported task first. Return fewer than 3, or [], rather than guess. Never invent group, project or repository names.
- Do not suggest what an existing task already covers.
- Each task must be possible with the available tools.
- The content must work on its own: say what to read, what to report, and what to say when nothing is new. Never refer to "this chat".
- project: only when the task has to read that project's files or code, copy its name exactly from the chats. Otherwise null, even if the chats it is based on belong to a project.
"#;

const FORMAT: &str = r#"- time is on the hour or at 15, 30 or 45 minutes past. Leave both the time and how often it runs ("every day", "weekly") out of title and description; they are shown separately.

Return only a JSON array:
[{"title":"","description":"","content":"","schedule":{"repeat":"daily|weekdays|weekly","time":"HH:mm","weekdays":[1]},"project":null,"basis":["chat titles used"]}]
"#;

/// 常驻工具没有现成的一句话用途，这里固定写；其余取按需加载工具组登记的用途。
const RESIDENT_TOOLS: [&str; 2] = [
    "Search the web and read web pages",
    "Read, search, and write local files, and run commands",
];

/// 发给模型的完整提示词。
pub fn prompt(request: &ScheduleSuggestRequest, tools: &[String], tasks: &[String]) -> String {
    let language = if request.locale == "zh-CN" {
        "- Write in Simplified Chinese, even when the chats are in another language. title: 4 to 8 Chinese characters. description: at most 20 Chinese characters, only what the user gets."
    } else {
        "- Write in English, even when the chats are in another language. title: 2 to 5 words. description: at most 12 words, only what the user gets."
    };
    let chats: Vec<String> = request
        .chats
        .iter()
        .map(|chat| match &chat.project {
            Some(project) => format!("{} | project: {project} | {}", chat.date, chat.title),
            None => format!("{} | {}", chat.date, chat.title),
        })
        .collect();
    let mut text = format!("{INSTRUCTIONS}{language}\n{FORMAT}");
    for (heading, lines) in [
        ("Available tools", tools),
        ("Existing tasks", tasks),
        (
            "What the app remembers about the user",
            &request.memories[..],
        ),
        ("Recent chats, newest first", &chats[..]),
    ] {
        if !lines.is_empty() {
            text.push_str(&format!("\n{heading}:\n"));
            for line in lines {
                // 标题与记忆里的换行会让一条变成几条
                let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
                text.push_str(&format!("- {line}\n"));
            }
        }
    }
    text
}

fn valid(suggestion: &ScheduleSuggestion) -> bool {
    let on_quarter = suggestion
        .schedule
        .time
        .split_once(':')
        .is_some_and(|(hour, minute)| {
            hour.len() == 2
                && hour.parse::<u8>().is_ok_and(|hour| hour < 24)
                && matches!(minute, "00" | "15" | "30" | "45")
        });
    let weekdays =
        suggestion.schedule.repeat != SuggestedRepeat::Weekly
            || suggestion.schedule.weekdays.as_ref().is_some_and(|days| {
                !days.is_empty() && days.iter().all(|day| (1..=7).contains(day))
            });
    on_quarter
        && weekdays
        && !suggestion.title.is_empty()
        && suggestion.title.encode_utf16().count() <= MAX_TITLE_LENGTH
        && !suggestion.description.is_empty()
        && !suggestion.content.is_empty()
}

/// 取出回答里的推荐：不合格的单条丢掉，最多留 3 条；不在 `projects` 里的项目名去掉。整段不是 JSON 数组时报错。
pub fn parse(answer: &str, projects: &[&str]) -> anyhow::Result<Vec<ScheduleSuggestion>> {
    // 有的模型会包上代码块
    let json = answer
        .find('[')
        .zip(answer.rfind(']'))
        .and_then(|(start, end)| answer.get(start..=end))
        .ok_or_else(|| anyhow::anyhow!("the model did not return a JSON array"))?;
    let items: Vec<Value> = serde_json::from_str(json)?;
    Ok(items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<ScheduleSuggestion>(item).ok())
        .map(|mut item| {
            for text in [&mut item.title, &mut item.description, &mut item.content] {
                *text = text.trim().to_owned();
            }
            item.description = item.description.trim_end_matches(['。', '.']).to_owned();
            item.project = item
                .project
                .filter(|name| projects.contains(&name.as_str()));
            item.schedule.weekdays = item
                .schedule
                .weekdays
                .filter(|_| item.schedule.repeat == SuggestedRepeat::Weekly)
                .map(|days| BTreeSet::from_iter(days).into_iter().collect());
            item
        })
        .filter(valid)
        .take(MAX_SUGGESTIONS)
        .collect())
}

/// 调用一次模型。没有可依据的对话，或是订阅模型（不能用于用户没有主动发起的请求，同自动起标题）时不调用，返回 None；
/// 模型答了但一条合适的都没有时是空清单，界面据此知道这一次已经用过模型。
pub async fn generate(
    generator: &Generator,
    request: &ScheduleSuggestRequest,
    tools: Vec<String>,
    tasks: Vec<String>,
) -> anyhow::Result<Option<Vec<ScheduleSuggestion>>> {
    if request.chats.is_empty() || generator.routes.is_subscription(&request.provider) {
        return Ok(None);
    }
    let route = generator
        .routes
        .resolve(&request.provider, &request.model)
        .ok_or_else(|| anyhow::anyhow!("the selected model is not available"))?;
    let tools: Vec<String> = RESIDENT_TOOLS
        .iter()
        .map(|&line| line.to_owned())
        .chain(tools)
        .collect();
    let stream = generator.stream(GenerateRequest {
        provider: request.provider.clone(),
        model: request.model.clone(),
        messages: vec![RequestMessage::User {
            content: vec![UserContent::Text {
                text: prompt(request, &tools, &tasks),
            }],
        }],
        max_tokens: Some(MAX_OUTPUT_TOKENS),
        reasoning_effort: route.model.reasoning_efforts.first().cloned(),
        ..Default::default()
    });
    let chunks: Vec<Value> = tokio::time::timeout(TIMEOUT, stream.collect())
        .await
        .map_err(|_| anyhow::anyhow!("generating suggestions timed out"))?;
    if let Some(finish) = chunks.iter().find(|chunk| chunk["type"] == "finish") {
        anyhow::ensure!(
            finish["reason"]["kind"] == "stop",
            "the model did not finish: {}",
            finish["reason"]
        );
        tracing::debug!("schedule: suggestions usage {}", finish["usage"]);
    }
    let answer: String = chunks
        .iter()
        .filter(|chunk| chunk["type"] == "block-end" && chunk["block"]["type"] == "text")
        .filter_map(|chunk| chunk["block"]["text"].as_str())
        .collect();
    let projects: Vec<&str> = request
        .chats
        .iter()
        .filter_map(|chat| chat.project.as_deref())
        .collect();
    parse(&answer, &projects).map(Some)
}
