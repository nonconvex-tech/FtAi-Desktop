//! 去哪里找 Skill、怎么扫一个目录，照 0.12 的 tests/discovery.test.ts（项目目录的用例翻译自旧版
//! `core-skills/src/loader_tests.rs`；坏条目只跳过自己是 0.12 相对 `skill-filesystem` 的改动）。

use std::path::{Path, PathBuf};

use ftai_plugin_skills::discovery::{SkillHomes, SkillRoot, scan_root, skill_roots};
use ftai_plugin_skills::types::{SkillIssueCode, SkillScope};

fn real(dir: &tempfile::TempDir) -> PathBuf {
    std::fs::canonicalize(dir.path()).unwrap()
}

fn write_skill(root: &Path, dir: &str, name: &str, description: &str) -> PathBuf {
    std::fs::create_dir_all(root.join(dir)).unwrap();
    let path = root.join(dir).join("SKILL.md");
    std::fs::write(
        &path,
        format!("---\nname: {name}\ndescription: {description}\n---\n\nBody.\n"),
    )
    .unwrap();
    path
}

fn homes(home: &Path) -> SkillHomes {
    SkillHomes {
        ftai_home: home.join(".ftai"),
        agents_home: home.join(".agents"),
        builtin_dir: Some(home.join("builtin")),
    }
}

/// 按优先级扫一遍：`<scope>:<name>`（同名的都留着，看先后）。
fn names_for(homes: &SkillHomes, cwd: Option<&Path>) -> Vec<String> {
    skill_roots(homes, &[], cwd)
        .iter()
        .flat_map(|root| scan_root(root).skills)
        .map(|scanned| {
            format!(
                "{}:{}",
                scanned.root.scope.as_str(),
                scanned.skill.document.name
            )
        })
        .collect()
}

fn user_root(path: &Path) -> SkillRoot {
    SkillRoot {
        path: path.to_path_buf(),
        scope: SkillScope::User,
        pack: None,
    }
}

#[test]
fn project_user_and_builtin_come_in_order_and_duplicates_are_all_scanned() {
    let home = tempfile::tempdir().unwrap();
    let h = homes(&real(&home));
    let repo_dir = tempfile::tempdir().unwrap();
    let repo = real(&repo_dir);
    std::fs::create_dir(repo.join(".git")).unwrap();
    write_skill(&repo.join(".ftai/skills"), "same", "same", "project ftai");
    write_skill(
        &repo.join(".agents/skills"),
        "same",
        "same",
        "project agents",
    );
    write_skill(&h.ftai_home.join("skills"), "same", "same", "user ftai");
    write_skill(&h.agents_home.join("skills"), "same", "same", "user agents");
    write_skill(h.builtin_dir.as_ref().unwrap(), "same", "same", "builtin");
    let found: Vec<(SkillScope, String)> = skill_roots(&h, &[], Some(&repo))
        .iter()
        .flat_map(|root| scan_root(root).skills)
        .map(|scanned| (scanned.root.scope, scanned.skill.document.description))
        .collect();
    assert_eq!(
        found,
        [
            (SkillScope::Repo, "project ftai".to_owned()),
            (SkillScope::Repo, "project agents".to_owned()),
            (SkillScope::User, "user ftai".to_owned()),
            (SkillScope::User, "user agents".to_owned()),
            (SkillScope::System, "builtin".to_owned()),
        ]
    );
}

#[test]
fn every_level_up_to_the_project_root_counts_nearest_first() {
    let home = tempfile::tempdir().unwrap();
    let h = homes(&real(&home));
    let repo_dir = tempfile::tempdir().unwrap();
    let repo = real(&repo_dir);
    std::fs::create_dir(repo.join(".git")).unwrap();
    std::fs::create_dir_all(repo.join("nested/inner")).unwrap();
    write_skill(&repo.join(".ftai/skills"), "root", "root-skill", "d");
    write_skill(
        &repo.join("nested/.ftai/skills"),
        "nested",
        "nested-skill",
        "d",
    );
    assert_eq!(
        names_for(&h, Some(&repo.join("nested/inner"))),
        ["repo:nested-skill", "repo:root-skill"]
    );
}

#[test]
fn discovery_stops_at_the_project_root_and_without_git_only_reads_the_cwd() {
    let home = tempfile::tempdir().unwrap();
    let h = homes(&real(&home));
    let outer_dir = tempfile::tempdir().unwrap();
    let outer = real(&outer_dir);
    write_skill(&outer.join(".ftai/skills"), "outer", "outer-skill", "d");
    std::fs::create_dir_all(outer.join("repo/.git")).unwrap();
    assert!(names_for(&h, Some(&outer.join("repo"))).is_empty());
    std::fs::create_dir_all(outer.join("plain/nested")).unwrap();
    assert!(names_for(&h, Some(&outer.join("plain/nested"))).is_empty());
}

#[test]
fn a_file_as_the_cwd_still_finds_project_skills() {
    let home = tempfile::tempdir().unwrap();
    let h = homes(&real(&home));
    let repo_dir = tempfile::tempdir().unwrap();
    let repo = real(&repo_dir);
    std::fs::create_dir(repo.join(".git")).unwrap();
    write_skill(&repo.join(".ftai/skills"), "repo", "repo-skill", "d");
    std::fs::write(repo.join("some-file.txt"), "contents").unwrap();
    assert_eq!(
        names_for(&h, Some(&repo.join("some-file.txt"))),
        ["repo:repo-skill"]
    );
}

#[test]
fn user_directories_under_a_home_cwd_are_not_project_directories() {
    let home_dir = tempfile::tempdir().unwrap();
    let home = real(&home_dir);
    let h = homes(&home);
    write_skill(&home.join(".ftai/skills"), "mine", "mine", "d");
    assert_eq!(names_for(&h, Some(&home)), ["user:mine"]);
}

#[test]
fn only_one_level_of_dir_skill_md_counts() {
    let dir = tempfile::tempdir().unwrap();
    let root = real(&dir);
    write_skill(&root, "visible", "visible", "d");
    write_skill(&root, ".system", "hidden", "d");
    std::fs::write(
        root.join("flat.md"),
        "---\nname: flat\ndescription: flat\n---\n",
    )
    .unwrap();
    write_skill(&root.join("group"), "nested", "nested", "d");
    let scan = scan_root(&user_root(&root));
    let names: Vec<_> = scan
        .skills
        .iter()
        .map(|scanned| scanned.skill.document.name.as_str())
        .collect();
    assert_eq!(names, ["visible"]);
    assert!(scan.issues.is_empty());
}

#[cfg(unix)]
#[test]
fn linked_skill_directories_are_followed_and_report_their_real_path() {
    let dir = tempfile::tempdir().unwrap();
    let root = real(&dir);
    let elsewhere_dir = tempfile::tempdir().unwrap();
    let elsewhere = real(&elsewhere_dir);
    let target = write_skill(&elsewhere, "linked", "linked", "d");
    std::os::unix::fs::symlink(elsewhere.join("linked"), root.join("linked")).unwrap();
    let scan = scan_root(&user_root(&root));
    let found: Vec<_> = scan
        .skills
        .iter()
        .map(|scanned| {
            (
                scanned.skill.document.name.clone(),
                scanned.skill.path.clone(),
            )
        })
        .collect();
    assert_eq!(found, [("linked".to_owned(), target)]);
}

#[cfg(unix)]
#[test]
fn a_bad_entry_only_skips_itself_and_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let root = real(&dir);
    write_skill(&root, "good", "good", "d");
    write_skill(&root, "Bad Name", "Bad Name", "d");
    std::fs::create_dir(root.join("no-frontmatter")).unwrap();
    std::fs::write(root.join("no-frontmatter/SKILL.md"), "just text").unwrap();
    // 循环链接（开发机上 ~/.agents/skills 里实际出现过）与坏链接
    std::os::unix::fs::symlink(root.join("loop"), root.join("loop")).unwrap();
    std::os::unix::fs::symlink(root.join("missing-target"), root.join("dangling")).unwrap();
    let scan = scan_root(&user_root(&root));
    let names: Vec<_> = scan
        .skills
        .iter()
        .map(|scanned| scanned.skill.document.name.as_str())
        .collect();
    assert_eq!(names, ["good"]);
    let issues: Vec<_> = scan
        .issues
        .iter()
        .map(|issue| (issue.path.clone(), issue.code))
        .collect();
    let path = |relative: &str| root.join(relative).to_string_lossy().into_owned();
    assert_eq!(
        issues,
        [
            (path("Bad Name/SKILL.md"), SkillIssueCode::NameInvalid),
            (path("dangling"), SkillIssueCode::Unreadable),
            (path("loop"), SkillIssueCode::Unreadable),
            (
                path("no-frontmatter/SKILL.md"),
                SkillIssueCode::FrontmatterMissing
            ),
        ]
    );
}

#[cfg(unix)]
#[test]
fn an_unreadable_skill_md_is_reported() {
    use std::os::unix::fs::PermissionsExt;
    // root 读得到一切，这条没法验
    if std::fs::read_dir("/root").is_ok() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = real(&dir);
    let path = write_skill(&root, "locked", "locked", "d");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let scan = scan_root(&user_root(&root));
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(scan.skills.is_empty());
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].path, path.to_string_lossy());
    assert_eq!(scan.issues[0].code, SkillIssueCode::Unreadable);
}

#[test]
fn a_missing_root_or_a_file_root_is_empty() {
    let dir = tempfile::tempdir().unwrap();
    let root = real(&dir);
    let missing = scan_root(&user_root(&root.join("missing")));
    assert!(missing.skills.is_empty() && missing.issues.is_empty());
    std::fs::write(root.join("file"), "x").unwrap();
    let file = scan_root(&user_root(&root.join("file")));
    assert!(file.skills.is_empty() && file.issues.is_empty());
}
