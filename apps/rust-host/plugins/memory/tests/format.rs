//! slug、索引与记忆文件的格式，照 0.12 的 tests/format.test.ts（slug 的用例又照搬旧版 `ftai_memories_read` 的单测）。

use ftai_plugin_memory::format::{
    IndexEntry, MemoryDocument, MemoryType, parse_index, render_index, render_memory,
    validate_memory_name,
};
use ftai_plugin_memory::redact::redact_secrets;
use ftai_plugin_memory::slug::project_slug;
use serde_yaml_ng::Value;

/// 参照实现：逐字节的 64 位 FNV-1a。
fn fnv1a(text: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in text.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

#[test]
fn slug_uses_the_whole_path_and_merges_separators() {
    assert_eq!(
        project_slug("/Users/alice/My Project"),
        "-Users-alice-My-Project"
    );
    assert_eq!(project_slug("C:\\Users\\alice\\repo"), "C-Users-alice-repo");
}

#[test]
fn slug_of_the_root_directory_is_root() {
    assert_eq!(project_slug("/"), "root");
}

#[test]
fn long_slugs_are_cut_at_180_and_hashed() {
    let path = format!("/tmp/{}", "segment/".repeat(80));
    let slug = project_slug(&path);
    assert!(slug.len() <= 197);
    assert!(slug.starts_with("-tmp-segment-"));
    let (_, hash) = slug.rsplit_once('-').unwrap();
    assert_eq!(hash.len(), 16);
    assert!(hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(project_slug(&path), slug);
    // 与旧版同一算法：哈希按整条路径的 UTF-8 字节算
    let long = format!("/{}", "a".repeat(200));
    assert_eq!(
        project_slug(&long),
        format!("-{}-{}", "a".repeat(179), fnv1a(&long))
    );
}

#[test]
fn names_are_lowercase_kebab_and_memory_is_reserved() {
    for name in ["package-manager", "a", "v2-notes"] {
        assert!(validate_memory_name(name).is_ok(), "{name}");
    }
    let long = "x".repeat(81);
    for name in [
        "",
        "memory",
        "Upper",
        "-a",
        "a-",
        "a--b",
        "a_b",
        "a.b",
        long.as_str(),
    ] {
        let error = validate_memory_name(name).unwrap_err();
        assert!(error.0.contains("must be 1-80 bytes"), "{name}: {error}");
    }
}

fn entry(name: &str, title: &str, description: &str) -> IndexEntry {
    IndexEntry {
        name: name.into(),
        title: title.into(),
        description: description.into(),
    }
}

#[test]
fn index_is_sorted_by_name_and_round_trips() {
    let entries = [
        entry("test-command", "Test command", "Run pnpm test."),
        entry("package-manager", "Package manager", "Use pnpm."),
    ];
    let text = render_index(&entries);
    assert_eq!(
        text,
        "# Memory index\n\n- [Package manager](package-manager.md) — Use pnpm.\n- [Test command](test-command.md) — Run pnpm test.\n"
    );
    let names: Vec<String> = parse_index(&text)
        .unwrap()
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    assert_eq!(names, ["package-manager", "test-command"]);
    assert_eq!(parse_index("# Memory index\n\n").unwrap(), []);
}

#[test]
fn broken_indexes_name_the_line() {
    let cases = [
        (
            "notes",
            "MEMORY.md is invalid: must start with `# Memory index` and one blank line",
        ),
        ("# Memory index\n\n\n", "line 3 must not be blank"),
        (
            "# Memory index\n\n* [A](a.md) — x\n",
            "line 3 must start with `- [`",
        ),
        (
            "# Memory index\n\n- [A](a.md) - x\n",
            "line 3 must use `) — ` before the description",
        ),
        (
            "# Memory index\n\n- [A](a.txt) — x\n",
            "line 3 must link to `<name>.md`",
        ),
        (
            "# Memory index\n\n- [A](a.md) — x\n- [B](a.md) — y\n",
            "line 4 duplicates `a.md`",
        ),
    ];
    for (text, expected) in cases {
        let error = parse_index(text).unwrap_err();
        assert!(error.0.contains(expected), "{text:?}: {error}");
    }
}

#[test]
fn memory_files_have_a_yaml_header_and_why_and_how() {
    let text = render_memory(&MemoryDocument {
        name: "package-manager",
        description: "Use pnpm: always, # even here.",
        memory_type: MemoryType::Project,
        content: "\nUse pnpm whenever a JavaScript package command is needed.\n",
        why: Some("The repository lockfile is pnpm-lock.yaml."),
        how_to_apply: Some("Run pnpm commands instead of npm or yarn."),
    });
    let parts: Vec<&str> = text.split("---\n").collect();
    let yaml: Value = serde_yaml_ng::from_str(parts[1]).unwrap();
    let expected: Value = serde_yaml_ng::from_str(
        "name: package-manager\ndescription: 'Use pnpm: always, # even here.'\nmetadata:\n  type: project\n",
    )
    .unwrap();
    assert_eq!(yaml, expected);
    assert_eq!(
        parts[2],
        "\nUse pnpm whenever a JavaScript package command is needed.\n\n**Why:** The repository lockfile is pnpm-lock.yaml.\n\n**How to apply:** Run pnpm commands instead of npm or yarn.\n"
    );
}

#[test]
fn long_descriptions_are_not_folded() {
    let description = "word ".repeat(60).trim().to_owned();
    let text = render_memory(&MemoryDocument {
        name: "a",
        description: &description,
        memory_type: MemoryType::User,
        content: "x",
        why: None,
        how_to_apply: None,
    });
    assert!(text.contains(&format!("description: {description}\n")));
}

/// 0.12 的 yaml 库与这里写出的引号可能不同，读回来的值必须是原样的字符串。
#[test]
fn header_values_read_back_as_the_same_strings() {
    for value in [
        "plain text",
        "yes",
        "no",
        "123",
        "1.5",
        "0x1f",
        "null",
        "~",
        "it's",
        "say \"hi\"",
        "- dash",
        "a #b",
        "记忆 中文",
        "x: y",
        "@at",
        "trailing ",
        " lead",
        "tab\tin",
        "`tick`",
        "[x]",
        "a, b",
        "*star",
        "ends:",
        "12:30",
        "line\\back",
    ] {
        let text = render_memory(&MemoryDocument {
            name: "2024",
            description: value,
            memory_type: MemoryType::User,
            content: "x",
            why: None,
            how_to_apply: None,
        });
        let yaml: Value = serde_yaml_ng::from_str(text.split("---\n").nth(1).unwrap()).unwrap();
        assert_eq!(
            yaml["description"],
            Value::String(value.into()),
            "{value:?}"
        );
        assert_eq!(yaml["name"], Value::String("2024".into()));
    }
}

#[test]
fn redaction_follows_the_four_legacy_rules() {
    assert_eq!(
        redact_secrets("key sk-12345678901234567890 end"),
        ("key [REDACTED_SECRET] end".to_owned(), true)
    );
    assert_eq!(
        redact_secrets("AKIAABCDEFGHIJKLMNOP").0,
        "[REDACTED_SECRET]"
    );
    assert_eq!(
        redact_secrets("Authorization: Bearer abcdefghijklmnop1234").0,
        "Authorization: Bearer [REDACTED_SECRET]"
    );
    assert_eq!(
        redact_secrets("password = \"hunter2hunter2\"").0,
        "password = \"[REDACTED_SECRET]\""
    );
    assert_eq!(redact_secrets("use pnpm"), ("use pnpm".to_owned(), false));
}
