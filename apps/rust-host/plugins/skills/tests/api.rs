//! 插件的 `ctx.skills`：读的是模型看到的同一份；注册的 Skill 排在项目的之后、用户的之前，受用户的开关管，重名报错，随注册撤销。

mod support;

use std::sync::Arc;

use ftai_ext::{
    ApiError, Callback, Caller, Registration, SKILLS_API, SkillRegistration, SkillResourceBase,
    StreamCallback,
};
use ftai_framework::Context;
use ftai_plugin_skills::types::SkillScope;
use futures::{FutureExt, StreamExt};
use serde_json::Value;
use support::{Options, harness, repo, skill};

fn caller() -> Caller {
    Caller {
        plugin: Some("probe".into()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
        process: 1,
    }
}

fn registration(scope: Context) -> Registration {
    let callback: Callback = Arc::new(|_| async { Ok(Value::Null) }.boxed());
    let stream: StreamCallback =
        Arc::new(|_| futures::stream::empty::<anyhow::Result<Value>>().boxed());
    Registration {
        scope,
        caller: caller(),
        callback,
        stream: stream.clone(),
        pull: stream,
    }
}

fn plugin_skill(name: &str, body: &str) -> SkillRegistration {
    SkillRegistration {
        path: None,
        name: name.into(),
        description: format!("{name} description"),
        when_to_use: None,
        invocation: None,
        source: "runtime".into(),
        resource_base: None,
        content: body.into(),
        metadata: None,
    }
}

fn code_of(error: anyhow::Error) -> &'static str {
    error.downcast::<ApiError>().unwrap().code
}

#[tokio::test]
async fn reads_match_what_the_model_sees() {
    let h = harness(Options::default()).await;
    let api = h.app.context().get(SKILLS_API).unwrap();
    let repo = repo(&h.home, "repo");
    skill(&repo.join(".ftai/skills"), "project-skill");
    let cwd = Some(repo.to_string_lossy().into_owned());

    let listed = api.list(&caller(), cwd.clone()).await.unwrap();
    let project = listed
        .iter()
        .find(|skill| skill.name == "project-skill")
        .unwrap();
    assert_eq!(project.source, "repo");
    assert_eq!(project.provider, "filesystem");
    assert!(project.path.as_deref().unwrap().ends_with("SKILL.md"));
    assert!(matches!(
        project.resource_base,
        Some(SkillResourceBase::Directory { .. })
    ));
    // 不给 cwd 时没有项目里的
    assert!(
        api.list(&caller(), None)
            .await
            .unwrap()
            .iter()
            .all(|skill| skill.name != "project-skill")
    );

    let snapshot = api.snapshot(&caller(), cwd.clone()).await.unwrap();
    assert!(snapshot.complete);
    assert_eq!(snapshot.skills, listed);
    let loaded = api
        .get(&caller(), "project-skill".into(), cwd.clone())
        .await
        .unwrap()
        .unwrap();
    assert!(!loaded.content.is_empty());
    assert_eq!(api.get(&caller(), "nope".into(), cwd).await.unwrap(), None);

    // 读不了的条目：照样给出读到的，complete 为 false
    std::fs::create_dir_all(h.user.join("broken")).unwrap();
    std::fs::write(h.user.join("broken/SKILL.md"), "no frontmatter").unwrap();
    assert!(!api.snapshot(&caller(), None).await.unwrap().complete);
}

#[tokio::test]
async fn registered_skills_rank_between_project_and_user_and_follow_the_switch() {
    let h = harness(Options::default()).await;
    let api = h.app.context().get(SKILLS_API).unwrap();
    let repo = repo(&h.home, "repo");
    let cwd = repo.as_path();
    let scope = h.app.context().child("registration");
    api.register(
        &registration(scope.clone()),
        plugin_skill("same-name", "from plugin"),
    )
    .unwrap();

    // 只有注册的：能读到，正文是注册时给的
    let loaded = h.skills.get("same-name", None).await.unwrap();
    assert_eq!(loaded.content, "from plugin");
    assert_eq!(loaded.summary.scope, SkillScope::Plugin);
    assert_eq!(loaded.summary.resource_base, None);

    // 用户的同名：插件的优先，用户的显示为被盖住
    skill(&h.user, "same-name");
    assert_eq!(
        h.skills.get("same-name", None).await.unwrap().content,
        "from plugin"
    );
    let list = h.skills.list(None).await;
    let user = list
        .skills
        .iter()
        .find(|entry| entry.scope == SkillScope::User)
        .unwrap();
    assert_eq!(user.shadowed_by.as_deref(), Some("plugin:probe/same-name"));

    // 项目的同名：项目的优先
    skill(&repo.join(".ftai/skills"), "same-name");
    assert_eq!(
        h.skills
            .get("same-name", Some(cwd))
            .await
            .unwrap()
            .summary
            .scope,
        SkillScope::Repo
    );

    // 关掉注册的：用户的顶上
    let id = "plugin:probe/same-name";
    h.skills.set_enabled(id, false).await.unwrap();
    assert_eq!(
        h.skills.get("same-name", None).await.unwrap().summary.scope,
        SkillScope::User
    );
    h.skills.set_enabled(id, true).await.unwrap();
    assert_eq!(
        h.skills.get("same-name", None).await.unwrap().summary.scope,
        SkillScope::Plugin
    );

    // 撤销之后就没有了，用户的回来
    scope.dispose();
    assert_eq!(
        h.skills.get("same-name", None).await.unwrap().summary.scope,
        SkillScope::User
    );
}

#[tokio::test]
async fn registrations_are_checked() {
    let h = harness(Options::default()).await;
    let api = h.app.context().get(SKILLS_API).unwrap();
    let scope = h.app.context().child("registration");
    let register = |skill| api.register(&registration(scope.clone()), skill);
    register(plugin_skill("taken", "x")).unwrap();
    assert_eq!(
        code_of(register(plugin_skill("taken", "y")).unwrap_err()),
        "SKILL_DUPLICATE"
    );
    assert_eq!(
        code_of(register(plugin_skill("Bad Name", "y")).unwrap_err()),
        "SKILL_INVALID"
    );
    let mut empty = plugin_skill("no-description", "y");
    empty.description = String::new();
    assert_eq!(code_of(register(empty).unwrap_err()), "SKILL_INVALID");
    // 第一项还在，正文没被第二项换掉
    assert_eq!(h.skills.get("taken", None).await.unwrap().content, "x");
}
