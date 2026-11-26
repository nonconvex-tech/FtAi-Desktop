//! npm 包（.tgz）的解包：去掉第一层目录、只收普通文件与目录、路径不能跳出目标目录。

use std::io::Write;
use std::path::Path;

use flate2::Compression;
use flate2::write::GzEncoder;
use ftai_install_source::extract_npm_tarball;
use tar::{EntryType, Header};

enum Entry<'a> {
    File(&'a str, &'a str),
    Dir(&'a str),
    Link(&'a str, &'a str),
}

/// 按原样的条目名打一个 tgz：名字直接写进头部，不经过 tar 库的路径校验，才能构造越界的条目。
fn tarball(entries: &[Entry]) -> Vec<u8> {
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    for entry in entries {
        let mut header = Header::new_ustar();
        let (name, kind, data): (&str, EntryType, &[u8]) = match entry {
            Entry::File(name, content) => (name, EntryType::Regular, content.as_bytes()),
            Entry::Dir(name) => (name, EntryType::Directory, b""),
            Entry::Link(name, _) => (name, EntryType::Symlink, b""),
        };
        let field = &mut header.as_old_mut().name;
        field.fill(0);
        field[..name.len()].copy_from_slice(name.as_bytes());
        if let Entry::Link(_, target) = entry {
            let link = &mut header.as_old_mut().linkname;
            link[..target.len()].copy_from_slice(target.as_bytes());
        }
        header.set_entry_type(kind);
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append(&header, data).unwrap();
    }
    let mut encoder = builder.into_inner().unwrap();
    encoder.flush().unwrap();
    encoder.finish().unwrap()
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn the_package_directory_is_stripped() {
    let dir = tempfile::tempdir().unwrap();
    let bytes = tarball(&[
        Entry::Dir("package/"),
        Entry::File("package/package.json", "{}"),
        Entry::File("package/manifest.json", "{\"id\":\"demo\"}"),
        Entry::File("package/docs/a.md", "# A"),
    ]);
    extract_npm_tarball(&bytes, dir.path()).unwrap();
    assert_eq!(read(&dir.path().join("manifest.json")), "{\"id\":\"demo\"}");
    assert_eq!(read(&dir.path().join("docs/a.md")), "# A");
    assert!(dir.path().join("package.json").is_file());
    assert!(!dir.path().join("package").exists());
}

#[test]
fn links_escaping_paths_and_top_level_files_are_rejected() {
    for (entries, expected) in [
        (
            vec![Entry::Link("package/docs/a.md", "../../etc/passwd")],
            "link",
        ),
        (
            vec![Entry::File("package/../evil.md", "x")],
            "relative path",
        ),
        (vec![Entry::File("/package/evil.md", "x")], "absolute path"),
        (vec![Entry::File("evil.md", "x")], "outside the package"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let error = extract_npm_tarball(&tarball(&entries), dir.path()).unwrap_err();
        assert!(error.0.contains(expected), "{}", error.0);
    }
}

#[test]
fn content_that_is_not_a_tarball_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    assert!(extract_npm_tarball(b"not a tarball", dir.path()).is_err());
}
