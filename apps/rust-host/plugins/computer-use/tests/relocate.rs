//! 正式版小程序搬到安装包外。
//!
//! 判断规则用假的系统操作测：摘要取包里 `Contents/Info.plist` 的内容（同一版本的包内容相同、摘要就相同），
//! 复制用普通的递归复制，停旧小程序只记一笔。文件系统用临时目录里的真目录，「防半截」看得到真实结果。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ftai_plugin_computer_use::relocate::{
    APP_NAME, BundleSystem, Launcher, ensure_outside_copy, outside_target, parse_cdhash,
};

/// 造一个假的小程序包：`Info.plist` 里写版本号（假摘要就是它），再放一个主程序文件。
fn make_bundle(app: &Path, version: &str) {
    fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
    fs::write(app.join("Contents/Info.plist"), version).unwrap();
    fs::write(
        app.join("Contents/MacOS/ftai-computer-use"),
        format!("binary {version}"),
    )
    .unwrap();
}

/// 包里写的版本；包不在或缺了 `Info.plist` 时为 `None`。
fn version_of(app: &Path) -> Option<String> {
    fs::read_to_string(app.join("Contents/Info.plist")).ok()
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// 目录下的条目名（排好序）；目录不在时为空。核对「没有留下复制到一半的临时目录」用。
fn entries(dir: &Path) -> Vec<String> {
    let Ok(read) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = read
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// 包里有这个文件时，假的签名校验不过（见 [`FakeBundles::verify`]）。
const TAMPERED: &str = "Contents/tampered";

/// 假的系统操作：按顺序记下每一步，可以让某一步失败。
#[derive(Default)]
struct FakeBundles {
    events: Mutex<Vec<&'static str>>,
    fail_copy: bool,
    fail_verify: bool,
    fail_stop: bool,
    /// 复制出来的包与原包不一样（摘要对不上）。
    corrupt_copy: bool,
    /// 停旧小程序那一刻，这个位置上的包是哪个版本（核对「先停旧的，再覆盖」）。
    watched: Option<PathBuf>,
    seen_at_stop: Mutex<Vec<Option<String>>>,
}

impl FakeBundles {
    fn record(&self, event: &'static str) {
        self.events.lock().unwrap().push(event);
    }

    fn events(&self) -> Vec<&'static str> {
        self.events.lock().unwrap().clone()
    }

    fn count(&self, event: &str) -> usize {
        self.events().iter().filter(|seen| **seen == event).count()
    }
}

impl BundleSystem for FakeBundles {
    fn digest(&self, app: &Path) -> anyhow::Result<String> {
        self.record("digest");
        version_of(app).ok_or_else(|| anyhow::anyhow!("not signed: {}", app.display()))
    }

    /// `fail_verify` 时一律校验不过；包里有 `Contents/tampered` 时也校验不过——
    /// 模拟只改了资源文件：假摘要（`Info.plist`）不变，真实的 CDHash 同样不变，但封条已破。
    fn verify(&self, app: &Path) -> anyhow::Result<()> {
        self.record("verify");
        anyhow::ensure!(!self.fail_verify, "a sealed resource is missing or invalid");
        anyhow::ensure!(
            !app.join(TAMPERED).exists(),
            "a sealed resource is missing or invalid"
        );
        Ok(())
    }

    fn copy(&self, from: &Path, to: &Path) -> anyhow::Result<()> {
        self.record("copy");
        anyhow::ensure!(!self.fail_copy, "no space left on device");
        copy_tree(from, to)?;
        if self.corrupt_copy {
            fs::write(to.join("Contents/Info.plist"), "corrupted")?;
        }
        Ok(())
    }

    fn stop_running(&self) -> anyhow::Result<()> {
        self.record("stop");
        if let Some(watched) = &self.watched {
            self.seen_at_stop.lock().unwrap().push(version_of(watched));
        }
        anyhow::ensure!(!self.fail_stop, "the old helper did not exit");
        Ok(())
    }
}

/// 临时目录里的一套位置：安装包里的小程序，与用户目录下的包外目标。
struct Layout {
    _dir: tempfile::TempDir,
    bundled: PathBuf,
    installed: PathBuf,
}

impl Layout {
    /// 安装包里放好 `v2` 的小程序；包外还什么都没有。
    fn new() -> Layout {
        let dir = tempfile::tempdir().unwrap();
        let bundled = dir
            .path()
            .join("FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app");
        let installed = dir
            .path()
            .join("home/Library/Application Support/FtAi Computer Use")
            .join(APP_NAME);
        make_bundle(&bundled, "v2");
        Layout {
            _dir: dir,
            bundled,
            installed,
        }
    }

    fn install_dir(&self) -> &Path {
        self.installed.parent().unwrap()
    }
}

// ---------- 副本判断 ----------

/// 场景：全新安装后第一次用电脑操控。
#[test]
fn 包外没有时整包复制过去并从包外拉起() {
    let layout = Layout::new();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v2"));
    assert_eq!(
        fs::read_to_string(layout.installed.join("Contents/MacOS/ftai-computer-use")).unwrap(),
        "binary v2"
    );
    // 安装包里的那份原样留着。
    assert_eq!(version_of(&layout.bundled).as_deref(), Some("v2"));
    // 复制到一半的临时目录不留下：目录里只有换上的那一份。
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 场景：老用户升级，旧版小程序还在从安装包里跑。包外没有时同样要先停掉它，
/// 否则这次调用连上的还是包内那个，屏幕录制仍算在 FtAi Desktop 名下。
#[test]
fn 包外没有时也先停掉正在跑的旧小程序再换上() {
    let layout = Layout::new();
    let fake = FakeBundles {
        watched: Some(layout.installed.clone()),
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(fake.count("stop"), 1);
    // 停的时候包外还没有换上新的。
    assert_eq!(*fake.seen_at_stop.lock().unwrap(), vec![None]);
}

/// 场景：小程序没有变化。
#[test]
fn 摘要相同时不复制直接从包外拉起() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v2");
    // 包外那份里多一个文件：被覆盖过就没了。
    fs::write(layout.installed.join("Contents/marker"), "kept").unwrap();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(fake.count("copy"), 0);
    assert_eq!(fake.count("stop"), 0, "没有变化时不该停掉正在跑的小程序");
    assert!(layout.installed.join("Contents/marker").exists());
}

/// 场景：再次升级，小程序有变化；升级后第一次使用时旧版还在跑。
#[test]
fn 摘要不同时先停掉旧小程序再整包覆盖() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v1");
    // 旧版里有、新版里没有的文件：整包覆盖后不该残留。
    fs::write(layout.installed.join("Contents/old-only"), "stale").unwrap();
    let fake = FakeBundles {
        watched: Some(layout.installed.clone()),
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v2"));
    assert!(!layout.installed.join("Contents/old-only").exists());
    assert_eq!(fake.count("stop"), 1);
    assert_eq!(
        *fake.seen_at_stop.lock().unwrap(),
        vec![Some("v1".to_string())],
        "要先停掉旧的小程序，再覆盖"
    );
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 包外那份坏了（读不出摘要）：当作不一致，整包覆盖。
#[test]
fn 包外那份读不出摘要时也整包覆盖() {
    let layout = Layout::new();
    fs::create_dir_all(layout.installed.join("Contents/MacOS")).unwrap();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v2"));
}

/// 包外目录的位置上是个文件，目录建不出来。
#[test]
fn 包外目录建不出来时退回从安装包里拉起() {
    let layout = Layout::new();
    fs::create_dir_all(layout.install_dir().parent().unwrap()).unwrap();
    fs::write(layout.install_dir(), "not a directory").unwrap();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert!(layout.install_dir().is_file());
}

/// 复制本身失败（如磁盘满）：退回包内，包外的旧副本不动，临时目录不留。
#[test]
fn 复制失败时退回从安装包里拉起且旧副本不动() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v1");
    let fake = FakeBundles {
        fail_copy: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v1"));
    assert_eq!(fake.count("stop"), 0);
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 场景：复制后签名校验不过。
#[test]
fn 复制后签名校验不过时退回从安装包里拉起() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v1");
    let fake = FakeBundles {
        fail_verify: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert_eq!(fake.count("verify"), 1, "复制之后要校验签名");
    // 校验不过的那份不换上，旧副本也不动；正在跑的小程序照常服务。
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v1"));
    assert_eq!(fake.count("stop"), 0);
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 复制出来的包摘要与安装包里的对不上：同样算校验不过。
#[test]
fn 复制后摘要对不上时退回从安装包里拉起() {
    let layout = Layout::new();
    let fake = FakeBundles {
        corrupt_copy: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert!(!layout.installed.exists(), "对不上的副本不该换上");
    assert_eq!(fake.count("stop"), 0);
    assert!(entries(layout.install_dir()).is_empty());
}

/// 旧小程序停不掉：不覆盖，退回包内（这次连上的仍是正在跑的那个，照常可用）。
#[test]
fn 停不掉旧小程序时不覆盖并退回从安装包里拉起() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v1");
    let fake = FakeBundles {
        fail_stop: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v1"));
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 安装包里的小程序没签名（读不出摘要）：没法判断一致，不复制，照旧从包内拉起。
#[test]
fn 安装包里的读不出摘要时不复制() {
    let layout = Layout::new();
    fs::remove_file(layout.bundled.join("Contents/Info.plist")).unwrap();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert_eq!(fake.count("copy"), 0);
    assert_eq!(fake.count("stop"), 0);
    assert!(!layout.installed.exists());
}

// ---------- 摘要相同时也校验包外那份 ----------

/// 包外那份被改了资源文件：CDHash 不变、校验不过。当成不一致，按现有流程先停旧再整包覆盖。
#[test]
fn 摘要相同但包外那份校验不过时重新复制() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v2");
    fs::write(layout.installed.join(TAMPERED), "changed").unwrap();
    let fake = FakeBundles {
        watched: Some(layout.installed.clone()),
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(fake.count("copy"), 1);
    assert!(
        !layout.installed.join(TAMPERED).exists(),
        "被改过的副本没换掉"
    );
    assert_eq!(
        *fake.seen_at_stop.lock().unwrap(),
        vec![Some("v2".to_string())],
        "要先停掉正在跑的小程序，再覆盖"
    );
    assert_eq!(entries(layout.install_dir()), vec![APP_NAME.to_string()]);
}

/// 包外那份校验不过、重新复制又失败：退回包内，被改过的那份不换上新的、也不拿来拉起。
#[test]
fn 摘要相同但包外那份校验不过且复制失败时退回包内() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v2");
    fs::write(layout.installed.join(TAMPERED), "changed").unwrap();
    let fake = FakeBundles {
        fail_copy: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert_eq!(fake.count("stop"), 0);
}

// ---------- 复制前清掉上次崩溃留下的临时目录 ----------

#[test]
fn 复制之前清掉上次崩溃留下的临时目录() {
    let layout = Layout::new();
    make_bundle(&layout.installed, "v1");
    let dir = layout.install_dir().to_path_buf();
    // 上次复制到一半崩溃留下的两个临时目录，一个里面还有半截的包。
    make_bundle(&dir.join(".staging-crashed-1").join(APP_NAME), "half");
    fs::create_dir(dir.join(".staging-crashed-2")).unwrap();
    // 不是我们起的名字：不碰。
    fs::write(dir.join("notes.txt"), "user file").unwrap();
    let fake = FakeBundles::default();

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.installed);
    assert_eq!(
        entries(&dir),
        vec![APP_NAME.to_string(), "notes.txt".to_string()]
    );
}

/// 这次复制失败退回包内，上次留下的临时目录同样已经清掉（清在复制之前）。
#[test]
fn 复制失败时上次留下的临时目录也已清掉() {
    let layout = Layout::new();
    let dir = layout.install_dir().to_path_buf();
    fs::create_dir_all(dir.join(".staging-crashed")).unwrap();
    let fake = FakeBundles {
        fail_copy: true,
        ..FakeBundles::default()
    };

    let app = ensure_outside_copy(&layout.bundled, &layout.installed, &fake);

    assert_eq!(app, layout.bundled);
    assert!(entries(&dir).is_empty(), "剩下 {:?}", entries(&dir));
}

// ---------- 包外目标 ----------

#[test]
fn 装在安装包里的小程序搬到用户目录下() {
    let target = outside_target(
        Path::new(
            "/Applications/FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app",
        ),
        Some(Path::new("/Users/u")),
    );

    assert_eq!(
        target.as_deref(),
        Some(Path::new(
            "/Users/u/Library/Application Support/FtAi Computer Use/FtAi Computer Use.app"
        ))
    );
}

/// 打包版跑在别的位置（如走查用的 dist-package 里）也一样：看的是「在不在别的应用包里」。
#[test]
fn 不在应用程序目录的安装包也搬() {
    let target = outside_target(
        Path::new(
            "/Users/u/src/dist-package/mac-arm64/FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app",
        ),
        Some(Path::new("/Users/u")),
    );

    assert!(target.is_some());
}

/// 场景：开发版。开发版小程序本来就装在包外，不搬。
#[test]
fn 开发版小程序不搬() {
    let target = outside_target(
        Path::new(
            "/Users/u/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app",
        ),
        Some(Path::new("/Users/u")),
    );

    assert_eq!(target, None);
}

#[test]
fn 不知道用户目录时不搬() {
    let target = outside_target(
        Path::new(
            "/Applications/FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app",
        ),
        None,
    );

    assert_eq!(target, None);
}

// ---------- 拉起前的确认 ----------

/// 场景：开发版。没有包外目标时原样用安装说明给的位置，不碰文件系统。
#[tokio::test]
async fn 没有包外目标时原样用安装说明给的小程序() {
    let layout = Layout::new();
    let fake = Arc::new(FakeBundles::default());
    let launcher = Launcher::new(Some(layout.bundled.clone()), None, fake.clone());

    assert_eq!(launcher.app().await, Some(layout.bundled.clone()));
    assert!(fake.events().is_empty());
    assert!(!layout.installed.exists());
}

/// 没有安装说明：没有可拉起的应用包，只连已经在运行的小程序（与现在一样）。
#[tokio::test]
async fn 没有安装说明时没有可拉起的小程序() {
    let layout = Layout::new();
    let fake = Arc::new(FakeBundles::default());

    let without_anything = Launcher::new(None, None, fake.clone());
    assert_eq!(without_anything.app().await, None);
    let without_bundled = Launcher::new(None, Some(layout.installed.clone()), fake.clone());
    assert_eq!(without_bundled.app().await, None);
    assert!(fake.events().is_empty());
}

/// 运行中包外那份被删掉了：再确认一次，重新复制过去。
#[tokio::test]
async fn 包外那份不在了就重新确认() {
    let layout = Layout::new();
    let fake = Arc::new(FakeBundles::default());
    let launcher = Launcher::new(
        Some(layout.bundled.clone()),
        Some(layout.installed.clone()),
        fake.clone(),
    );
    assert_eq!(launcher.app().await, Some(layout.installed.clone()));

    fs::remove_dir_all(&layout.installed).unwrap();

    assert_eq!(launcher.app().await, Some(layout.installed.clone()));
    assert_eq!(version_of(&layout.installed).as_deref(), Some("v2"));
    assert_eq!(fake.count("copy"), 2);
}

// ---------- 真实的系统操作 ----------

#[test]
fn 从codesign的输出里取出摘要() {
    let output = "\
Executable=/Applications/FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app/Contents/MacOS/ftai-computer-use
Identifier=tech.ft.ftai-desktop.computer-use
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20500 size=11117 flags=0x10000(runtime) hashes=336+7 location=embedded
Hash type=sha256 size=32
CandidateCDHash sha256=547ed392fa4562d1432492f7c913a0fd8057df48
CandidateCDHashFull sha256=547ed392fa4562d1432492f7c913a0fd8057df483ff8d7c101c6dda24c57f2ad
Hash choices=sha256
CDHash=547ed392fa4562d1432492f7c913a0fd8057df48
Signature size=9123
TeamIdentifier=ABCDE12345
";

    assert_eq!(
        parse_cdhash(output).as_deref(),
        Some("547ed392fa4562d1432492f7c913a0fd8057df48")
    );
}

#[test]
fn codesign的输出里没有摘要时取不到() {
    let output = "/tmp/x.app: code object is not signed at all\n";

    assert_eq!(parse_cdhash(output), None);
    assert_eq!(parse_cdhash("CandidateCDHash sha256=abc\n"), None);
}
