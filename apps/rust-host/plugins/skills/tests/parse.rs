//! SKILL.md 与 `agents/ftai.yaml` 的解析，照 0.12 的 tests/parse.test.ts（冒号修复、名字缺省与 ftai.yaml 的用例翻译自
//! 旧版 `core-skills/src/loader_tests.rs`，调用字段的用例翻译自 0.12 的 `skill-filesystem` 的单测）。

use std::path::PathBuf;

use ftai_plugin_skills::parse::{load_skill, parse_skill_document, repair_frontmatter_scalars};
use ftai_plugin_skills::types::{Invocation, SkillIssueCode};

fn skill_dir(
    root: &tempfile::TempDir,
    frontmatter: &str,
    body: &str,
    ftai_yaml: Option<&str>,
) -> PathBuf {
    let dir = std::fs::canonicalize(root.path())
        .unwrap()
        .join("demo-skill");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("SKILL.md"),
        format!("---\n{frontmatter}\n---\n\n{body}\n"),
    )
    .unwrap();
    if let Some(yaml) = ftai_yaml {
        std::fs::create_dir_all(dir.join("agents")).unwrap();
        std::fs::write(dir.join("agents").join("ftai.yaml"), yaml).unwrap();
    }
    dir
}

fn parse(frontmatter: &str) -> ftai_plugin_skills::parse::SkillDocument {
    parse_in(frontmatter, "demo-skill")
}

fn parse_in(frontmatter: &str, directory: &str) -> ftai_plugin_skills::parse::SkillDocument {
    parse_skill_document(&format!("---\n{frontmatter}\n---\nBody.\n"), directory).unwrap()
}

fn issue(raw: &str, directory: &str) -> (SkillIssueCode, Option<String>) {
    let error = parse_skill_document(raw, directory).unwrap_err();
    (error.code, error.detail)
}

fn issue_of(frontmatter: &str) -> (SkillIssueCode, Option<String>) {
    issue(&format!("---\n{frontmatter}\n---\nBody.\n"), "demo-skill")
}

const DEFAULT: Invocation = Invocation {
    model_invocable: true,
    user_invocable: true,
};

#[test]
fn reads_name_description_body_and_the_default_invocation() {
    let root = tempfile::tempdir().unwrap();
    let dir = skill_dir(
        &root,
        "name: demo-skill\ndescription: does things",
        "# Title\n\nBody text.",
        None,
    );
    let skill = load_skill(&dir).unwrap().unwrap();
    assert_eq!(skill.document.name, "demo-skill");
    assert_eq!(skill.document.description, "does things");
    assert_eq!(skill.document.invocation, DEFAULT);
    assert_eq!(skill.document.content, "# Title\n\nBody text.");
    assert_eq!(skill.path, dir.join("SKILL.md"));
    assert_eq!(skill.directory, dir);
}

#[test]
fn a_missing_name_falls_back_to_the_directory_name() {
    assert_eq!(parse_in("description: d", "from-dir").name, "from-dir");
    assert_eq!(
        parse_in("name: \"\"\ndescription: d", "from-dir").name,
        "from-dir"
    );
}

#[test]
fn line_breaks_and_runs_of_whitespace_collapse_to_one_space() {
    assert_eq!(
        parse("name: demo\ndescription: |\n  first line\n  second   line").description,
        "first line second line"
    );
}

#[test]
fn the_short_description_comes_from_metadata_and_is_kept_however_long() {
    let long = "x".repeat(2000);
    assert_eq!(
        parse(&format!(
            "name: demo\ndescription: d\nmetadata:\n  short-description: {long}"
        ))
        .short_description
        .as_deref(),
        Some(long.as_str())
    );
}

#[test]
fn unquoted_descriptions_with_colons_are_quoted_and_read_again() {
    assert_eq!(
        parse("name: colon-description\ndescription: AWS deployment patterns: ECS Fargate, Lambda, and S3")
            .description,
        "AWS deployment patterns: ECS Fargate, Lambda, and S3"
    );
    assert_eq!(
        parse("name: d\ndescription: long description\nmetadata:\n  short-description: What's included: builds and tests")
            .short_description
            .as_deref(),
        Some("What's included: builds and tests")
    );
}

#[test]
fn unknown_fields_are_quoted_when_they_need_it() {
    assert_eq!(
        parse("name: repaired\ndescription: valid description\nargument-hint: <duration: e.g. 7d, 2w>\ntags: [next,@supabase/ssr]").name,
        "repaired"
    );
}

#[test]
fn block_scalars_are_kept_and_only_other_lines_repaired() {
    assert_eq!(
        parse(
            "name: block\ndescription: |-\n  Build for AWS: ECS\nargument-hint: <duration: e.g. 7d>"
        )
        .description,
        "Build for AWS: ECS"
    );
}

#[test]
fn the_repair_leaves_quoted_values_comments_and_urls_alone() {
    assert_eq!(
        repair_frontmatter_scalars("name: demo\ndescription: \"a: b\"\nurl: https://example.com"),
        None
    );
    assert_eq!(
        repair_frontmatter_scalars("description: a: b # note").as_deref(),
        Some("description: 'a: b' # note")
    );
}

#[test]
fn crlf_and_whitespace_around_the_fences_are_read() {
    let document = parse_skill_document(
        "--- \r\nname: crlf\r\ndescription: d\r\n---\r\nBody\r\n",
        "x",
    )
    .unwrap();
    assert_eq!(document.name, "crlf");
    assert_eq!(document.content, "Body");
}

#[test]
fn problems_are_reported_with_their_codes() {
    use SkillIssueCode::*;
    assert_eq!(issue("no frontmatter", "x"), (FrontmatterMissing, None));
    assert_eq!(issue("---\nname: bad", "x"), (FrontmatterMissing, None));
    assert_eq!(issue("---\n---\nBody", "x"), (FrontmatterMissing, None));
    assert_eq!(
        issue_of("name: demo\ndescription: d\ndescription: e").0,
        FrontmatterInvalid
    );
    assert_eq!(
        issue_of("- a\n- b"),
        (
            FrontmatterInvalid,
            Some("frontmatter must be a YAML mapping".into())
        )
    );
    assert_eq!(issue_of("name: demo"), (DescriptionMissing, None));
    assert_eq!(
        issue_of("name: Demo Skill\ndescription: d"),
        (NameInvalid, Some("Demo Skill".into()))
    );
    assert_eq!(
        issue_of(&format!("name: {}\ndescription: d", "a".repeat(65))).0,
        NameInvalid
    );
    assert_eq!(
        issue("---\ndescription: d\n---\nBody.\n", "My Skill"),
        (NameInvalid, Some("My Skill".into()))
    );
    assert_eq!(
        issue_of("name: 12\ndescription: d"),
        (NameInvalid, Some("12".into()))
    );
}

#[test]
fn invocation_fields_take_0_12_booleans_and_reject_legacy_camel_case() {
    assert_eq!(
        parse("name: a\ndescription: d\ndisable-model-invocation: yes\nuser-invocable: off")
            .invocation,
        Invocation {
            model_invocable: false,
            user_invocable: false
        }
    );
    assert_eq!(
        parse("name: a\ndescription: d\ndisable-model-invocation: '0'").invocation,
        DEFAULT
    );
    assert_eq!(
        issue_of("name: a\ndescription: d\nuserInvocable: true").0,
        SkillIssueCode::InvocationInvalid
    );
    assert_eq!(
        issue_of("name: a\ndescription: d\nuser-invocable: maybe").0,
        SkillIssueCode::InvocationInvalid
    );
}

#[test]
fn a_directory_without_skill_md_is_not_a_skill() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(load_skill(root.path()).unwrap(), None);
}

#[test]
fn ftai_yaml_gives_the_display_name_and_a_preferred_short_description() {
    let root = tempfile::tempdir().unwrap();
    let dir = skill_dir(
        &root,
        "name: demo-skill\ndescription: d\nmetadata:\n  short-description: from frontmatter",
        "Body",
        Some("interface:\n  display_name: \"Demo Skill\"\n  short_description: \"from yaml\""),
    );
    let skill = load_skill(&dir).unwrap().unwrap();
    assert_eq!(skill.display_name.as_deref(), Some("Demo Skill"));
    assert_eq!(
        skill.document.short_description.as_deref(),
        Some("from yaml")
    );
}

#[test]
fn allow_implicit_invocation_false_keeps_the_model_out_but_not_the_user() {
    let root = tempfile::tempdir().unwrap();
    let dir = skill_dir(
        &root,
        "name: demo-skill\ndescription: d",
        "Body",
        Some("policy:\n  allow_implicit_invocation: false\n"),
    );
    assert_eq!(
        load_skill(&dir).unwrap().unwrap().document.invocation,
        Invocation {
            model_invocable: false,
            user_invocable: true
        }
    );
}

#[test]
fn a_broken_ftai_yaml_is_ignored() {
    let broken = tempfile::tempdir().unwrap();
    let dir = skill_dir(
        &broken,
        "name: demo-skill\ndescription: d",
        "Body",
        Some("interface: [broken"),
    );
    let skill = load_skill(&dir).unwrap().unwrap();
    assert_eq!(skill.document.name, "demo-skill");
    assert!(skill.document.invocation.model_invocable);
    let long = tempfile::tempdir().unwrap();
    let dir = skill_dir(
        &long,
        "name: demo-skill\ndescription: d",
        "Body",
        Some(&format!(
            "interface:\n  display_name: \"{}\"\n",
            "x".repeat(65)
        )),
    );
    assert_eq!(load_skill(&dir).unwrap().unwrap().display_name, None);
}
