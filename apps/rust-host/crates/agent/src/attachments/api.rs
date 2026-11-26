//! 给 TS 插件的 `attachments` 服务（0.12 的 `ctx.attachments`，SDK 另包一层）。字节按 base64 传；失败带附件的错误码与
//! 0.12 原文的说明，SDK 据此翻成 `AttachmentError`（`isImageAdmissionError` 照 0.12 按错误码判断）。
//!
//! 分块上传（SDK 的 `saveFileStream`）跨进程只能分几次调用。上传的生命就是 `uploadFile` 这个流：`appendFile` 把块放进它的通道，
//! `finishFile` 关掉通道，存好后流给出引用。丢掉流（插件中止、插件进程退出）即丢掉存储那边的暂存 future，暂存文件随之删除；
//! 发布是整份的（暂存文件落盘后才硬链接），中途不会出现半个附件。通道有界：宿主写不过来时 `appendFile` 等着，插件读多快都
//! 不会把文件堆在宿主内存里。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use ftai_ext::{
    ApiError, AttachmentsApi, Caller, FileRef, FileUpload, FileUploadFrame, ImageAttachmentLimits,
    ImageRef, ImageRequestTarget, ImageUpload, RequestImageVersion,
};
use futures::future::{self, BoxFuture};
use futures::stream::{self, BoxStream};
use futures::{FutureExt, StreamExt};
use tokio::sync::mpsc;

use super::{
    AttachmentError, AttachmentErrorCode, AttachmentStore, IMAGE_LIMITS, ImageInput,
    decode_image_base64,
};

/// 两块之间最多等这么久。插件卡住时（还活着、不再追加也不中止）这次上传失败，暂存文件删除。
const UPLOAD_IDLE: Duration = Duration::from_secs(5 * 60);
/// 通道里最多排几块，排满时 `appendFile` 等着。
const UPLOAD_QUEUE: usize = 4;

/// 进行中的上传 → 它的块的去处。
type Uploads = Arc<Mutex<HashMap<String, mpsc::Sender<Vec<u8>>>>>;

pub(crate) struct Attachments {
    store: Arc<AttachmentStore>,
    uploads: Uploads,
    upload_idle: Duration,
}

impl Attachments {
    pub(crate) fn new(store: Arc<AttachmentStore>) -> Attachments {
        Attachments::with_idle(store, UPLOAD_IDLE)
    }

    fn with_idle(store: Arc<AttachmentStore>, upload_idle: Duration) -> Attachments {
        Attachments {
            store,
            uploads: Arc::default(),
            upload_idle,
        }
    }
}

fn failed(error: AttachmentError) -> anyhow::Error {
    ApiError::new(error.code.as_str(), error.to_string()).into()
}

fn image_input(image: ImageUpload) -> Result<ImageInput, AttachmentError> {
    Ok(ImageInput {
        data: decode_image_base64(&image.data)?,
        media_type: image.media_type,
        name: image.name,
    })
}

/// 解出 base64 的文件（0.12 的 admitEncodedFile）：只认规范的写法，空文件可以。
fn decode_file_base64(data: &str) -> Result<Vec<u8>, AttachmentError> {
    let invalid = || {
        AttachmentError::new(
            AttachmentErrorCode::InvalidFileBase64,
            "File upload is not canonical base64.",
        )
    };
    let engine = base64::engine::general_purpose::STANDARD;
    let decoded = engine.decode(data).map_err(|_| invalid())?;
    if engine.encode(&decoded) != data {
        return Err(invalid());
    }
    Ok(decoded)
}

fn upload_gone() -> AttachmentError {
    AttachmentError::new(
        AttachmentErrorCode::AttachmentWriteFailed,
        "Unable to persist attachment.",
    )
}

/// 上传结束（存好、失败或流被丢掉）时摘掉：之后的追加报错，通道的发送端随之关闭。
struct UploadEntry {
    uploads: Uploads,
    id: String,
}

impl Drop for UploadEntry {
    fn drop(&mut self) {
        self.uploads.lock().unwrap().remove(&self.id);
    }
}

impl AttachmentsApi for Attachments {
    fn image_limits(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<ImageAttachmentLimits>> {
        future::ready(Ok(IMAGE_LIMITS)).boxed()
    }

    fn validate_image(
        &self,
        _caller: &Caller,
        image: ImageUpload,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let store = self.store.clone();
        async move {
            let input = image_input(image).map_err(failed)?;
            store.validate_image(input).await.map_err(failed)
        }
        .boxed()
    }

    fn save_images(
        &self,
        _caller: &Caller,
        images: Vec<ImageUpload>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<ImageRef>>> {
        let store = self.store.clone();
        async move {
            let inputs = images
                .into_iter()
                .map(image_input)
                .collect::<Result<Vec<_>, AttachmentError>>()
                .map_err(failed)?;
            store.save_images(inputs).await.map_err(failed)
        }
        .boxed()
    }

    fn save_image(
        &self,
        _caller: &Caller,
        image: ImageUpload,
    ) -> BoxFuture<'static, anyhow::Result<ImageRef>> {
        let store = self.store.clone();
        async move {
            let input = image_input(image).map_err(failed)?;
            store.save_image(input).await.map_err(failed)
        }
        .boxed()
    }

    fn read_image(
        &self,
        _caller: &Caller,
        image: ImageRef,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let store = self.store.clone();
        async move {
            let data = store.read_image(&image).await.map_err(failed)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(data))
        }
        .boxed()
    }

    fn image_host_path(
        &self,
        _caller: &Caller,
        image: ImageRef,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let path = self.store.image_host_path(&image);
        async move { Ok(path.map_err(failed)?.to_string_lossy().into_owned()) }.boxed()
    }

    fn read_image_request(
        &self,
        _caller: &Caller,
        image: ImageRef,
        target: ImageRequestTarget,
    ) -> BoxFuture<'static, anyhow::Result<RequestImageVersion>> {
        let store = self.store.clone();
        async move {
            let targeted = store
                .read_image_request_for(&image, target)
                .await
                .map_err(failed)?;
            let version = targeted.version;
            Ok(RequestImageVersion {
                variant_id: targeted.variant_id,
                attachment: image,
                bytes: version.data.len() as u64,
                data: base64::engine::general_purpose::STANDARD.encode(version.data),
                media_type: version.media_type,
                width: version.width,
                height: version.height,
                has_alpha: targeted.has_alpha,
            })
        }
        .boxed()
    }

    fn save_file(
        &self,
        _caller: &Caller,
        file: FileUpload,
    ) -> BoxFuture<'static, anyhow::Result<FileRef>> {
        let store = self.store.clone();
        async move {
            let data = decode_file_base64(&file.data).map_err(failed)?;
            store
                .save_file(data, file.name.as_deref())
                .await
                .map_err(failed)
        }
        .boxed()
    }

    fn upload_file(
        &self,
        _caller: &Caller,
        name: Option<String>,
    ) -> BoxStream<'static, anyhow::Result<FileUploadFrame>> {
        let id = uuid::Uuid::new_v4().to_string();
        let (chunks, received) = mpsc::channel(UPLOAD_QUEUE);
        self.uploads.lock().unwrap().insert(id.clone(), chunks);
        let entry = UploadEntry {
            uploads: self.uploads.clone(),
            id: id.clone(),
        };
        let (store, idle) = (self.store.clone(), self.upload_idle);
        // 通道关闭（finishFile）即来源结束；等块超时即来源出错，存储按写入失败报，暂存文件删除
        let source = stream::unfold(received, move |mut received| async move {
            match tokio::time::timeout(idle, received.recv()).await {
                Ok(Some(chunk)) => Some((Ok(chunk), received)),
                Ok(None) => None,
                Err(_) => Some((Err(anyhow::anyhow!("no chunk within {idle:?}")), received)),
            }
        });
        let saved = async move {
            let _entry = entry;
            let file = store
                .save_file_stream(source, name.as_deref())
                .await
                .map_err(failed)?;
            Ok(FileUploadFrame::Saved { file })
        };
        stream::once(future::ready(Ok(FileUploadFrame::Started { upload: id })))
            .chain(stream::once(saved))
            .boxed()
    }

    fn append_file(
        &self,
        _caller: &Caller,
        upload: String,
        data: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let chunks = self.uploads.lock().unwrap().get(&upload).cloned();
        async move {
            let chunk = decode_file_base64(&data).map_err(failed)?;
            chunks
                .ok_or_else(upload_gone)
                .map_err(failed)?
                .send(chunk)
                .await
                .map_err(|_| failed(upload_gone()))
        }
        .boxed()
    }

    fn finish_file(
        &self,
        _caller: &Caller,
        upload: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let chunks = self.uploads.lock().unwrap().remove(&upload);
        async move { chunks.map(drop).ok_or_else(upload_gone).map_err(failed) }.boxed()
    }

    fn read_file_chunk(
        &self,
        _caller: &Caller,
        file: FileRef,
        offset: u64,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let store = self.store.clone();
        async move {
            let chunk = store.read_file_chunk(&file, offset).await.map_err(failed)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(chunk))
        }
        .boxed()
    }

    fn file_host_path(
        &self,
        _caller: &Caller,
        file: FileRef,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let path = self.store.file_host_path(&file);
        async move { Ok(path.map_err(failed)?.to_string_lossy().into_owned()) }.boxed()
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    fn caller() -> Caller {
        Caller {
            plugin: None,
            first_party: false,
            app: None,
            capabilities: ftai_ext::Capabilities::ALL,
        }
    }

    fn pending(home: &Path) -> usize {
        std::fs::read_dir(home.join("attachments/v1/tmp")).map_or(0, |entries| entries.count())
    }

    async fn started(uploads: &mut BoxStream<'static, anyhow::Result<FileUploadFrame>>) -> String {
        match uploads.next().await.unwrap().unwrap() {
            FileUploadFrame::Started { upload } => upload,
            other => panic!("expected started, got {other:?}"),
        }
    }

    fn encoded(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[tokio::test]
    async fn uploads_save_on_finish_and_stay_private_until_then() {
        let home = tempfile::tempdir().unwrap();
        let api = Attachments::new(AttachmentStore::new(home.path()));
        let mut frames = api.upload_file(&caller(), Some("../report.txt".into()));
        let upload = started(&mut frames).await;
        api.append_file(&caller(), upload.clone(), encoded(b"hello "))
            .await
            .unwrap();
        api.append_file(&caller(), upload.clone(), encoded(b"world"))
            .await
            .unwrap();
        // 驱动上传的流要有人读：同插件进程那边的 `serve` 一直在读
        let saved = tokio::spawn(async move { frames.next().await.unwrap().unwrap() });
        api.finish_file(&caller(), upload.clone()).await.unwrap();
        let FileUploadFrame::Saved { file } = saved.await.unwrap() else {
            panic!("expected saved");
        };
        assert_eq!(file.name, "report.txt");
        assert_eq!(file.bytes, 11);
        let path = api.store.file_host_path(&file).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"hello world");
        assert_eq!(pending(home.path()), 0);
        // 结束之后再追加报错
        let late = api.append_file(&caller(), upload, encoded(b"x")).await;
        let error = late.unwrap_err().downcast::<ApiError>().unwrap();
        assert_eq!(error.code, "ATTACHMENT_WRITE_FAILED");
    }

    #[tokio::test]
    async fn dropping_the_stream_removes_the_staged_file() {
        let home = tempfile::tempdir().unwrap();
        let api = Attachments::new(AttachmentStore::new(home.path()));
        let mut frames = api.upload_file(&caller(), None);
        let upload = started(&mut frames).await;
        api.append_file(&caller(), upload.clone(), encoded(b"partial"))
            .await
            .unwrap();
        // 读着流，暂存文件才建好（等下一块时把流丢掉）。建之前要把目录落盘，机器忙时可能很慢
        tokio::time::timeout(Duration::from_secs(20), async {
            while pending(home.path()) == 0 {
                assert!(
                    tokio::time::timeout(Duration::from_millis(10), frames.next())
                        .await
                        .is_err()
                );
            }
        })
        .await
        .unwrap();
        assert_eq!(pending(home.path()), 1);
        drop(frames);
        assert_eq!(pending(home.path()), 0);
        assert!(
            api.append_file(&caller(), upload, encoded(b"x"))
                .await
                .is_err()
        );
        // 没有留下任何对象
        assert!(!home.path().join("attachments/v1/file-objects").exists());
    }

    #[tokio::test]
    async fn an_idle_upload_fails_and_removes_the_staged_file() {
        let home = tempfile::tempdir().unwrap();
        let api =
            Attachments::with_idle(AttachmentStore::new(home.path()), Duration::from_millis(50));
        let mut frames = api.upload_file(&caller(), None);
        let upload = started(&mut frames).await;
        api.append_file(&caller(), upload.clone(), encoded(b"partial"))
            .await
            .unwrap();
        let error = frames.next().await.unwrap().unwrap_err();
        let error = error.downcast::<ApiError>().unwrap();
        assert_eq!(error.code, "ATTACHMENT_WRITE_FAILED");
        assert_eq!(pending(home.path()), 0);
        assert!(frames.next().await.is_none());
        assert!(
            api.append_file(&caller(), upload, encoded(b"x"))
                .await
                .is_err()
        );
    }

    #[test]
    fn files_only_take_canonical_base64() {
        assert_eq!(decode_file_base64("").unwrap(), b"");
        assert_eq!(decode_file_base64("aGk=").unwrap(), b"hi");
        for invalid in ["aGk", "aGl=", "a b"] {
            assert_eq!(
                decode_file_base64(invalid).unwrap_err().code,
                AttachmentErrorCode::InvalidFileBase64,
                "{invalid}"
            );
        }
    }
}
