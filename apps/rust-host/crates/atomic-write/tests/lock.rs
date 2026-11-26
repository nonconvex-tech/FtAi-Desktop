//! 原子替换与写锁：与 0.12 同一套协议的可观察行为——锁文件的位置与内容、持有者退出后的接管、
//! 记录不完整或持有者还在时的等待与超时、操作失败时照样释放。

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use ftai_atomic_write::{DEFAULT_LOCK_WAIT, WriteOptions, with_file_lock, write_file_atomic};

const OPTIONS: WriteOptions = WriteOptions {
    mode: 0o600,
    dir_mode: Some(0o700),
};

/// 一个确定已经退出的进程的 pid：起一个马上结束的子进程（测试程序自己的 `--list`）并等它退出。
fn exited_pid() -> u32 {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn atomic_write_replaces_content_and_leaves_no_temp_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nested").join("doc.yaml");
    write_file_atomic(&path, b"first", OPTIONS).unwrap();
    write_file_atomic(&path, b"second", OPTIONS).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "second");
    assert_eq!(entries(&dir.path().join("nested")), ["doc.yaml"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[tokio::test]
async fn lock_file_holds_the_pid_and_is_removed_on_both_outcomes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("doc.yaml");
    let lock = dir.path().join("doc.yaml.lock");
    let seen = with_file_lock(&path, DEFAULT_LOCK_WAIT, || async {
        Ok(std::fs::read_to_string(&lock)?)
    })
    .await
    .unwrap();
    assert_eq!(seen, format!("{}\n", std::process::id()));
    assert!(!lock.exists());

    let failed: anyhow::Result<()> = with_file_lock(&path, DEFAULT_LOCK_WAIT, || async {
        anyhow::bail!("operation failed")
    })
    .await;
    assert_eq!(failed.unwrap_err().to_string(), "operation failed");
    assert!(!lock.exists());
}

#[tokio::test]
async fn concurrent_writers_are_serialized() {
    let dir = tempfile::tempdir().unwrap();
    let path = Arc::new(dir.path().join("doc.yaml"));
    let inside = Arc::new(AtomicUsize::new(0));
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let (path, inside) = (path.clone(), inside.clone());
        tasks.push(tokio::spawn(async move {
            with_file_lock(&path, Duration::from_secs(10), || async {
                assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
                tokio::time::sleep(Duration::from_millis(10)).await;
                inside.fetch_sub(1, Ordering::SeqCst);
                Ok(())
            })
            .await
        }));
    }
    for task in tasks {
        task.await.unwrap().unwrap();
    }
}

#[tokio::test]
async fn lock_of_an_exited_holder_is_taken_over() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("doc.yaml");
    std::fs::write(
        dir.path().join("doc.yaml.lock"),
        format!("{}\n", exited_pid()),
    )
    .unwrap();
    with_file_lock(&path, Duration::from_millis(500), || async { Ok(()) })
        .await
        .unwrap();
    // 认领文件随接管一起清理
    assert!(entries(dir.path()).is_empty());
}

#[tokio::test]
async fn incomplete_record_or_live_holder_is_waited_for_until_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("doc.yaml");
    let lock = dir.path().join("doc.yaml.lock");
    // 只写了一半的记录什么也证明不了；本进程自己的 pid 是活的
    for record in [
        String::new(),
        "12".to_owned(),
        format!("{}\n", std::process::id()),
    ] {
        std::fs::write(&lock, &record).unwrap();
        let error = with_file_lock(&path, Duration::from_millis(100), || async { Ok(()) })
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("timed out waiting for the writer lock"),
            "{error}"
        );
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), record);
    }
}

#[tokio::test]
async fn waiter_acquires_once_the_holder_releases() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("doc.yaml");
    let lock = dir.path().join("doc.yaml.lock");
    std::fs::write(&lock, format!("{}\n", std::process::id())).unwrap();
    let release = {
        let lock = lock.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            std::fs::remove_file(lock).unwrap();
        })
    };
    with_file_lock(&path, Duration::from_secs(5), || async { Ok(()) })
        .await
        .unwrap();
    release.await.unwrap();
}
