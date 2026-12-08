//! 按路径的文件操作（宿主协议方法 `ftaiFiles.*`），照 0.12 的 `@ftai/plugin-files`（取代旧版 app-server 的 `fs/*` 与
//! `fuzzyFileSearch`）。
//!
//! 桌面端在新对话页（还没有会话）就要浏览与搜索文件，git 面板要监听工作区外的 git 目录，所以按路径提供，不按会话限定根目录。
//! 不限制路径范围：调用方是本机的界面，旧版同样能读写任意路径。
//!
//! - 列目录、元数据、读写（[`entries`]）；读出与写入的字节都以 base64 经宿主协议传递（宿主协议只有 JSON 文本帧）。
//! - 新建空白项目的目录（[`project_directory`]）。
//! - 监听（[`watch`]）：流式方法，丢掉流即取消。
//! - 模糊搜索（[`search`]）：遍历、索引与匹配来自 0.12 的原生模块（[`walk`]、`index`、`live`），直接编进宿主。

pub mod content_search;
pub mod entries;
mod index;
mod live;
pub mod project_directory;
pub mod search;
pub mod types;
pub mod walk;
pub mod watch;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use ftai_framework::{Context, PluginSpec};
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use serde::Deserialize;

pub use index::Hit;
use search::SearchIndexes;
use types::{FileContent, WatchTarget};

/// 多久检查一次闲置的搜索索引（闲置满 10 分钟关掉）。
const IDLE_SWEEP: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct PathParams {
    path: String,
}

#[derive(Deserialize)]
struct WriteTextParams {
    path: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteTextCheckedParams {
    path: String,
    text: String,
    expected_hash: Option<String>,
}

#[derive(Deserialize)]
struct CreateFileParams {
    path: String,
    #[serde(default)]
    text: String,
}

#[derive(Deserialize)]
struct RenameParams {
    from: String,
    to: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchContentParams {
    roots: Vec<String>,
    query: String,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    max_matches: Option<usize>,
}

/// 宿主协议只有 JSON 文本帧，字节以 base64 放在 `data` 里，与 `ftaiFiles.read` 的返回对称。
#[derive(Deserialize)]
struct WriteBytesParams {
    path: String,
    data: String,
}

#[derive(Deserialize)]
struct ProjectDirectoryParams {
    name: String,
}

#[derive(Deserialize)]
struct WatchParams {
    targets: Vec<WatchTarget>,
}

#[derive(Deserialize)]
struct SearchParams {
    roots: Vec<String>,
    query: String,
}

/// 文件读写多是阻塞调用：放到阻塞线程上，不占宿主的异步线程。
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, RemoteError> + Send + 'static,
) -> Result<T, RemoteError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(RemoteError::internal)?
}

fn home_dir() -> Result<PathBuf, RemoteError> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| RemoteError::internal("cannot locate the home directory"))
}

/// 插件：登记 `ftaiFiles.*`；停用时关掉全部搜索索引（停下后台的遍历与监听、释放内存），进行中的监听流随之结束。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("files", |ctx: Context, (): ()| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let indexes = Arc::new(SearchIndexes::live());
        let disposed = indexes.clone();
        ctx.effect(move || disposed.dispose());
        let swept = indexes.clone();
        ctx.spawn(async move {
            loop {
                tokio::time::sleep(IDLE_SWEEP).await;
                swept.close_idle();
            }
        });

        remote.call(&ctx, "ftaiFiles.list", |params: PathParams| {
            blocking(move || entries::list_directory(&params.path))
        })?;
        remote.call(&ctx, "ftaiFiles.stat", |params: PathParams| {
            blocking(move || entries::file_metadata(&params.path))
        })?;
        remote.call(&ctx, "ftaiFiles.read", |params: PathParams| {
            blocking(move || {
                let bytes = entries::read_file_bytes(&params.path)?;
                Ok(FileContent {
                    data: base64::engine::general_purpose::STANDARD.encode(bytes),
                })
            })
        })?;
        remote.call(&ctx, "ftaiFiles.writeText", |params: WriteTextParams| {
            blocking(move || entries::write_text_file(&params.path, &params.text))
        })?;
        remote.call(&ctx, "ftaiFiles.readTextChecked", |params: PathParams| {
            blocking(move || entries::read_text_checked(&params.path))
        })?;
        remote.call(
            &ctx,
            "ftaiFiles.writeTextChecked",
            |params: WriteTextCheckedParams| {
                blocking(move || {
                    entries::write_text_checked(
                        &params.path,
                        &params.text,
                        params.expected_hash.as_deref(),
                    )
                })
            },
        )?;
        remote.call(&ctx, "ftaiFiles.createFile", |params: CreateFileParams| {
            blocking(move || entries::create_file(&params.path, &params.text))
        })?;
        remote.call(&ctx, "ftaiFiles.createDir", |params: PathParams| {
            blocking(move || entries::create_dir(&params.path))
        })?;
        remote.call(&ctx, "ftaiFiles.rename", |params: RenameParams| {
            blocking(move || entries::rename_entry(&params.from, &params.to))
        })?;
        remote.call(&ctx, "ftaiFiles.trash", |params: PathParams| {
            blocking(move || entries::trash_entry(&params.path))
        })?;
        remote.call(
            &ctx,
            "ftaiFiles.searchContent",
            |params: SearchContentParams| {
                blocking(move || {
                    content_search::search_content(
                        &params.roots,
                        &params.query,
                        params.case_sensitive,
                        params.max_matches,
                    )
                })
            },
        )?;
        remote.call(&ctx, "ftaiFiles.writeBytes", |params: WriteBytesParams| {
            blocking(move || {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(&params.data)
                    .map_err(|error| {
                        RemoteError::new(
                            "ftai-files/invalid-data",
                            format!("data is not valid base64: {error}"),
                        )
                    })?;
                entries::write_file_bytes(&params.path, &bytes)
            })
        })?;
        remote.call(
            &ctx,
            "ftaiFiles.createProjectDirectory",
            |params: ProjectDirectoryParams| {
                blocking(move || {
                    project_directory::create_project_directory(&params.name, &home_dir()?)
                })
            },
        )?;
        let scope = ctx.clone();
        remote.stream(&ctx, "ftaiFiles.watch", move |params: WatchParams| {
            match watch::watch_paths(&params.targets, watch::DEBOUNCE) {
                Ok((frames, task)) => {
                    // 驱动任务挂在插件的作用域上：停用时中止，流随之结束
                    scope.spawn(task);
                    frames.map(Ok).boxed()
                }
                Err(error) => futures::stream::once(async move { Err(error) }).boxed(),
            }
        })?;
        let searched = indexes.clone();
        remote.call(&ctx, "ftaiFiles.search", move |params: SearchParams| {
            let indexes = searched.clone();
            async move { search::search_files(&indexes, &params.roots, &params.query).await }
        })?;
        Ok(())
    })
    .inject(&[REMOTE.name()])
}
