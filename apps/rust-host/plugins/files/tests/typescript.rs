//! 界面用的边界类型（文件读写、监听与搜索）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_files::types::{
    CheckedTextRead, ContentSearchFile, ContentSearchMatch, ContentSearchResult, DirectoryEntry,
    FileContent, FileMetadata, ProjectDirectory, SearchHit, WatchFrame, WatchTarget,
    WriteTextCheckedResult,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-files",
        "packages/client/app/src/client/types/host/files.ts",
        TypeModule::default()
            .add::<DirectoryEntry>()
            .add::<FileMetadata>()
            .add::<FileContent>()
            .add::<ProjectDirectory>()
            .add::<WatchTarget>()
            .add::<WatchFrame>()
            .add::<SearchHit>()
            .add::<CheckedTextRead>()
            .add::<WriteTextCheckedResult>()
            .add::<ContentSearchMatch>()
            .add::<ContentSearchFile>()
            .add::<ContentSearchResult>(),
    );
}
