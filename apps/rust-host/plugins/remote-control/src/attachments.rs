//! 远程会话附件直传 OSS（端到端压缩加密 + 预签名 HTTP PUT/GET）：
//!
//! - 控制端本机宿主（`ftaiRemoteControl.prepareRemoteAttachments`）：
//!   1. 图片沿用单张大小与格式嗅探校验，直接生成 `image` 内容块随 `session.prompt` 发送；
//!   2. 普通文件在端上流式 zstd 压缩（已压缩格式自动跳过）并用一次性随机密钥分块 `ChaCha20-Poly1305` 加密
//!      到临时密文文件，拿精确 `Content-Length` 经服务端预签名 PUT URL 裸二进制直传 OSS（零 base64、零服务端数据面带宽）；
//!   3. 返回不透明 `transferId` 与一次性密钥等元数据，由前端经现有 E2E 加密通道交给被控端导入。
//! - 被控端宿主（`ftaiRemoteControl.importAttachment`，对控制端放开）：
//!   1. 按 `transferId` 向服务端换取短期 OSS 预签名 GET URL；
//!   2. 流式拉取密文 → 边解密边（条件）zstd 解压（严格校验原始大小上限防压缩炸弹，并核对明文 `sha256`）→
//!      直接流式写入被控端 `AttachmentStore`（[`Engine::upload_file`]）签发 `receiptId`；
//!   3. 拉取结束（无论成功失败）尽力通知服务端删除 OSS 临时对象。

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key as AeadKey, Nonce};
use ftai_agent::attachments::{AttachmentStore, ImageMediaType, sniff_image_media_type};
use ftai_agent::engine::Engine;
use ftai_plugin_ftai_account::types::FtaiConnection;
use ftai_remote::RemoteError;
use futures::{Stream, StreamExt};
use reqwest::header::{CONTENT_LENGTH, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;

use crate::api;
use crate::controller::Controller;
use crate::service::RemoteControl;

/// 远程单文件压缩加密后的最大传输字节数（128 MiB，与服务端预签名上限对齐）。
pub const MAX_ENCRYPTED_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// 远程单文件解压后的最大原始字节数（512 MiB，防压缩炸弹）。
pub const MAX_ORIGINAL_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// 分块 AEAD 明文块大小（64 KiB）。
const CRYPTO_CHUNK_BYTES: usize = 64 * 1024;
/// 分块 AEAD 认证标签长度。
const AEAD_TAG_BYTES: usize = 16;
/// 密文流魔数与版本号（共 5 字节头）。
const STREAM_MAGIC: &[u8; 4] = b"FTRA";
const STREAM_VERSION: u8 = 1;
/// 分块 AEAD 关联数据。
const STREAM_AAD: &[u8] = b"ftai-remote-attachment-v1";
/// zstd 默认压缩等级（兼顾吞吐与压缩比）。
const ZSTD_LEVEL: i32 = 3;
/// OSS 大文件传输超时（5 分钟）。
const OSS_TRANSFER_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// 压缩编码类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferEncoding {
    Zstd,
    Raw,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AttachmentKind {
    Image,
    File,
}

#[derive(Deserialize)]
pub(crate) struct LocalAttachment {
    kind: AttachmentKind,
    path: PathBuf,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrepareRemoteAttachmentsParams {
    pub server_id: String,
    pub attachments: Vec<LocalAttachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupRemoteAttachmentsParams {
    pub server_id: String,
    pub transfer_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAttachmentParams {
    pub session_id: String,
    pub name: String,
    pub transfer_id: String,
    pub key: String,
    pub encoding: TransferEncoding,
    pub original_bytes: u64,
    pub encrypted_bytes: u64,
    pub sha256: String,
}

fn unreadable(name: &str, cause: impl std::fmt::Display) -> RemoteError {
    RemoteError::new(
        "ftai-sessions/attachment-unreadable",
        format!("cannot read attachment \"{name}\": {cause}"),
    )
    .with_details(json!({ "name": name }))
}

fn remote_file_too_large(name: &str, limit_bytes: u64) -> RemoteError {
    RemoteError::new(
        "ftai-remote-control/file-too-large",
        format!("remote attachment \"{name}\" exceeds {limit_bytes} bytes"),
    )
    .with_details(json!({ "name": name, "limitBytes": limit_bytes }))
}

fn remote_transfer_failed(message: impl Into<String>) -> RemoteError {
    let message = message.into();
    RemoteError::new(
        "ftai-remote-control/attachment-transfer-failed",
        message.clone(),
    )
    .with_details(json!({ "message": message }))
}

/// 扩展名提示的图片格式：与 `ftai-plugin-sessions` 保持一致。
fn image_media_type(attachment: &LocalAttachment) -> Option<ImageMediaType> {
    if !matches!(attachment.kind, AttachmentKind::Image) {
        return None;
    }
    match attachment
        .path
        .extension()?
        .to_str()?
        .to_lowercase()
        .as_str()
    {
        "png" => Some(ImageMediaType::Png),
        "jpg" | "jpeg" => Some(ImageMediaType::Jpeg),
        "webp" => Some(ImageMediaType::Webp),
        "gif" => Some(ImageMediaType::Gif),
        _ => None,
    }
}

/// 已压缩或二进制媒体格式跳过二次压缩，避免浪费 CPU 反而增大体积。
pub fn should_compress(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return true;
    };
    !matches!(
        ext.to_ascii_lowercase().as_str(),
        "gz" | "tgz"
            | "zip"
            | "7z"
            | "zst"
            | "zstd"
            | "xz"
            | "bz2"
            | "rar"
            | "br"
            | "lz4"
            | "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "gif"
            | "heic"
            | "avif"
            | "mp4"
            | "mov"
            | "mkv"
            | "avi"
            | "webm"
            | "mp3"
            | "aac"
            | "flac"
            | "ogg"
            | "woff2"
            | "pdf"
            | "docx"
            | "xlsx"
            | "pptx"
            | "jar"
            | "apk"
            | "dmg"
    )
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn random_key() -> Result<[u8; 32], RemoteError> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key)
        .map_err(|error| remote_transfer_failed(format!("failed to generate key: {error}")))?;
    Ok(key)
}

fn chunk_nonce(index: u64, is_final: bool) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[0] = u8::from(is_final);
    nonce[4..].copy_from_slice(&index.to_be_bytes());
    nonce
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 分块 `ChaCha20-Poly1305` 流式写入器：
/// 格式为 `b"FTRA" || 1u8 || (len_u32_le || ciphertext_with_tag)*`，末块使用 `is_final = true` 的 nonce 防截断。
struct ChunkEncryptWriter<W: Write> {
    inner: W,
    cipher: ChaCha20Poly1305,
    buf: Vec<u8>,
    chunk_index: u64,
    written_bytes: u64,
    max_written_bytes: u64,
    header_written: bool,
    finished: bool,
}

impl<W: Write> ChunkEncryptWriter<W> {
    fn new(inner: W, key: &[u8; 32], max_written_bytes: u64) -> Self {
        Self {
            inner,
            cipher: ChaCha20Poly1305::new(AeadKey::from_slice(key)),
            buf: Vec::with_capacity(CRYPTO_CHUNK_BYTES),
            chunk_index: 0,
            written_bytes: 0,
            max_written_bytes,
            header_written: false,
            finished: false,
        }
    }

    fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
        let next = self
            .written_bytes
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| io::Error::other("encrypted stream size overflow"))?;
        if next > self.max_written_bytes {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "encrypted payload exceeds transfer limit",
            ));
        }
        self.inner.write_all(bytes)?;
        self.written_bytes = next;
        Ok(())
    }

    fn ensure_header(&mut self) -> io::Result<()> {
        if !self.header_written {
            let mut header = [0u8; 5];
            header[..4].copy_from_slice(STREAM_MAGIC);
            header[4] = STREAM_VERSION;
            self.write_raw(&header)?;
            self.header_written = true;
        }
        Ok(())
    }

    fn emit_chunk(&mut self, plaintext: &[u8], is_final: bool) -> io::Result<()> {
        self.ensure_header()?;
        let nonce = chunk_nonce(self.chunk_index, is_final);
        let ciphertext = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad: STREAM_AAD,
                },
            )
            .map_err(|_| io::Error::other("chunk encryption failed"))?;
        let len = u32::try_from(ciphertext.len())
            .map_err(|_| io::Error::other("ciphertext chunk too large"))?;
        self.write_raw(&len.to_le_bytes())?;
        self.write_raw(&ciphertext)?;
        self.chunk_index = self
            .chunk_index
            .checked_add(1)
            .ok_or_else(|| io::Error::other("chunk index overflow"))?;
        Ok(())
    }

    fn finish(mut self) -> io::Result<(W, u64)> {
        if !self.finished {
            let tail = std::mem::take(&mut self.buf);
            self.emit_chunk(&tail, true)?;
            self.inner.flush()?;
            self.finished = true;
        }
        Ok((self.inner, self.written_bytes))
    }
}

impl<W: Write> Write for ChunkEncryptWriter<W> {
    fn write(&mut self, mut data: &[u8]) -> io::Result<usize> {
        let total = data.len();
        while !data.is_empty() {
            let space = CRYPTO_CHUNK_BYTES - self.buf.len();
            let take = space.min(data.len());
            self.buf.extend_from_slice(&data[..take]);
            data = &data[take..];
            // 仅当后续还有字节或缓冲已满且要继续写时才刷出非末块；若刚好写满且还有数据则刷出。
            if self.buf.len() == CRYPTO_CHUNK_BYTES && !data.is_empty() {
                let block =
                    std::mem::replace(&mut self.buf, Vec::with_capacity(CRYPTO_CHUNK_BYTES));
                self.emit_chunk(&block, false)?;
            }
        }
        Ok(total)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// 分块 `ChaCha20-Poly1305` 流式读取器：严格验证魔数、块序、AEAD 标签与末块完整性。
struct ChunkDecryptReader<R: Read> {
    inner: R,
    cipher: ChaCha20Poly1305,
    chunk_index: u64,
    header_read: bool,
    eof: bool,
    plain_buf: Vec<u8>,
    plain_pos: usize,
    read_encrypted: u64,
    max_encrypted: u64,
}

impl<R: Read> ChunkDecryptReader<R> {
    fn new(inner: R, key: &[u8; 32], max_encrypted: u64) -> Self {
        Self {
            inner,
            cipher: ChaCha20Poly1305::new(AeadKey::from_slice(key)),
            chunk_index: 0,
            header_read: false,
            eof: false,
            plain_buf: Vec::new(),
            plain_pos: 0,
            read_encrypted: 0,
            max_encrypted,
        }
    }

    fn read_counted(&mut self, buf: &mut [u8]) -> io::Result<()> {
        let next = self
            .read_encrypted
            .checked_add(buf.len() as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "encrypted size overflow"))?;
        if next > self.max_encrypted {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "encrypted payload exceeds limit",
            ));
        }
        self.inner.read_exact(buf)?;
        self.read_encrypted = next;
        Ok(())
    }

    fn read_next_chunk(&mut self) -> io::Result<bool> {
        if self.eof {
            return Ok(false);
        }
        if !self.header_read {
            let mut header = [0u8; 5];
            self.read_counted(&mut header)?;
            if &header[..4] != STREAM_MAGIC || header[4] != STREAM_VERSION {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid encrypted attachment header",
                ));
            }
            self.header_read = true;
        }
        let mut len_bytes = [0u8; 4];
        self.read_counted(&mut len_bytes)?;
        let len = u32::from_le_bytes(len_bytes) as usize;
        if len < AEAD_TAG_BYTES || len > CRYPTO_CHUNK_BYTES + AEAD_TAG_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid encrypted chunk length",
            ));
        }
        let mut ciphertext = vec![0u8; len];
        self.read_counted(&mut ciphertext)?;

        // 先尝试按非末块解；若认证失败，再尝试按末块解（末块之后绝不能再有尾随字节）。
        if let Ok(plain) = self.cipher.decrypt(
            Nonce::from_slice(&chunk_nonce(self.chunk_index, false)),
            Payload {
                msg: &ciphertext,
                aad: STREAM_AAD,
            },
        ) {
            self.chunk_index += 1;
            self.plain_buf = plain;
            self.plain_pos = 0;
            return Ok(true);
        }
        let plain = self
            .cipher
            .decrypt(
                Nonce::from_slice(&chunk_nonce(self.chunk_index, true)),
                Payload {
                    msg: &ciphertext,
                    aad: STREAM_AAD,
                },
            )
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "attachment authentication failed (corrupted or truncated)",
                )
            })?;
        // 确认末块之后没有多余未认证字节
        let mut trailing = [0u8; 1];
        if self.inner.read(&mut trailing)? != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unexpected trailing data after final encrypted chunk",
            ));
        }
        self.chunk_index += 1;
        self.eof = true;
        self.plain_buf = plain;
        self.plain_pos = 0;
        Ok(!self.plain_buf.is_empty())
    }
}

impl<R: Read> Read for ChunkDecryptReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.plain_pos >= self.plain_buf.len() {
            if !self.read_next_chunk()? {
                return Ok(0);
            }
        }
        let available = &self.plain_buf[self.plain_pos..];
        let take = available.len().min(out.len());
        out[..take].copy_from_slice(&available[..take]);
        self.plain_pos += take;
        Ok(take)
    }
}

/// 端上流式压缩并加密生成的临时密文文件（Drop 时自动清理）。
struct PreparedEncryptedFile {
    temp_file: NamedTempFile,
    key: [u8; 32],
    encoding: TransferEncoding,
    original_bytes: u64,
    encrypted_bytes: u64,
    sha256: String,
}

/// 在阻塞线程池把本机文件流式压缩（可选）+ 分块 AEAD 加密写入临时文件，不把大文件读入内存。
fn encrypt_file_to_temp(
    src_path: &Path,
    display_name: &str,
    max_original_bytes: u64,
    max_encrypted_bytes: u64,
) -> Result<PreparedEncryptedFile, RemoteError> {
    let metadata = std::fs::metadata(src_path).map_err(|e| unreadable(display_name, e))?;
    if !metadata.is_file() {
        return Err(unreadable(display_name, "not a file"));
    }
    let expected_size = metadata.len();
    if expected_size > max_original_bytes {
        return Err(remote_file_too_large(display_name, max_original_bytes));
    }

    let key = random_key()?;
    let encoding = if should_compress(src_path) {
        TransferEncoding::Zstd
    } else {
        TransferEncoding::Raw
    };

    let mut source = std::fs::File::open(src_path).map_err(|e| unreadable(display_name, e))?;
    let temp = NamedTempFile::new()
        .map_err(|e| remote_transfer_failed(format!("failed to create temp file: {e}")))?;
    let temp_writer = temp
        .reopen()
        .map_err(|e| remote_transfer_failed(format!("failed to open temp file: {e}")))?;

    let mut hasher = Sha256::new();
    let mut original_bytes = 0u64;
    let mut buf = vec![0u8; CRYPTO_CHUNK_BYTES];

    let encrypted_bytes = match encoding {
        TransferEncoding::Zstd => {
            let encryptor = ChunkEncryptWriter::new(temp_writer, &key, max_encrypted_bytes);
            let mut encoder = zstd::stream::write::Encoder::new(encryptor, ZSTD_LEVEL)
                .map_err(|e| remote_transfer_failed(format!("zstd init failed: {e}")))?;
            loop {
                let n = source
                    .read(&mut buf)
                    .map_err(|e| unreadable(display_name, e))?;
                if n == 0 {
                    break;
                }
                original_bytes = original_bytes
                    .checked_add(n as u64)
                    .ok_or_else(|| remote_file_too_large(display_name, max_original_bytes))?;
                if original_bytes > max_original_bytes {
                    return Err(remote_file_too_large(display_name, max_original_bytes));
                }
                hasher.update(&buf[..n]);
                if let Err(err) = encoder.write_all(&buf[..n]) {
                    if err.kind() == io::ErrorKind::FileTooLarge {
                        return Err(remote_file_too_large(display_name, max_encrypted_bytes));
                    }
                    return Err(remote_transfer_failed(format!(
                        "compression/encryption failed: {err}"
                    )));
                }
            }
            let encryptor = encoder.finish().map_err(|err| {
                if err.kind() == io::ErrorKind::FileTooLarge {
                    remote_file_too_large(display_name, max_encrypted_bytes)
                } else {
                    remote_transfer_failed(format!("zstd finish failed: {err}"))
                }
            })?;
            let (_, encrypted_bytes) = encryptor.finish().map_err(|err| {
                if err.kind() == io::ErrorKind::FileTooLarge {
                    remote_file_too_large(display_name, max_encrypted_bytes)
                } else {
                    remote_transfer_failed(format!("encryption finish failed: {err}"))
                }
            })?;
            encrypted_bytes
        }
        TransferEncoding::Raw => {
            let mut encryptor = ChunkEncryptWriter::new(temp_writer, &key, max_encrypted_bytes);
            loop {
                let n = source
                    .read(&mut buf)
                    .map_err(|e| unreadable(display_name, e))?;
                if n == 0 {
                    break;
                }
                original_bytes = original_bytes
                    .checked_add(n as u64)
                    .ok_or_else(|| remote_file_too_large(display_name, max_original_bytes))?;
                if original_bytes > max_original_bytes {
                    return Err(remote_file_too_large(display_name, max_original_bytes));
                }
                hasher.update(&buf[..n]);
                if let Err(err) = encryptor.write_all(&buf[..n]) {
                    if err.kind() == io::ErrorKind::FileTooLarge {
                        return Err(remote_file_too_large(display_name, max_encrypted_bytes));
                    }
                    return Err(remote_transfer_failed(format!("encryption failed: {err}")));
                }
            }
            let (_, encrypted_bytes) = encryptor.finish().map_err(|err| {
                if err.kind() == io::ErrorKind::FileTooLarge {
                    remote_file_too_large(display_name, max_encrypted_bytes)
                } else {
                    remote_transfer_failed(format!("encryption finish failed: {err}"))
                }
            })?;
            encrypted_bytes
        }
    };

    Ok(PreparedEncryptedFile {
        temp_file: temp,
        key,
        encoding,
        original_bytes,
        encrypted_bytes,
        sha256: hex_encode(&hasher.finalize()),
    })
}

/// 将加密后的临时文件按精确 `Content-Length` 流式 PUT 到 OSS 预签名 URL。
async fn put_encrypted_file(
    client: &reqwest::Client,
    upload_url: &str,
    headers: &BTreeMap<String, String>,
    temp_file: &NamedTempFile,
    encrypted_bytes: u64,
) -> Result<(), RemoteError> {
    let std_file = temp_file
        .reopen()
        .map_err(|e| remote_transfer_failed(format!("failed to reopen temp file: {e}")))?;
    let file = tokio::fs::File::from_std(std_file);
    let stream = futures::stream::try_unfold(file, |mut file| async move {
        let mut buf = vec![0u8; CRYPTO_CHUNK_BYTES];
        let n = file.read(&mut buf).await?;
        if n == 0 {
            return Ok::<_, io::Error>(None);
        }
        buf.truncate(n);
        Ok(Some((buf, file)))
    });
    let body = reqwest::Body::wrap_stream(stream);

    let mut request = client
        .put(upload_url)
        .timeout(OSS_TRANSFER_TIMEOUT)
        .header(CONTENT_LENGTH, encrypted_bytes);
    for (name, value) in headers {
        let header_name = HeaderName::from_bytes(name.as_bytes()).map_err(|e| {
            remote_transfer_failed(format!("invalid presigned header name {name}: {e}"))
        })?;
        let header_value = HeaderValue::from_str(value).map_err(|e| {
            remote_transfer_failed(format!("invalid presigned header value for {name}: {e}"))
        })?;
        request = request.header(header_name, header_value);
    }

    let response = request
        .body(body)
        .send()
        .await
        .map_err(|e| remote_transfer_failed(format!("OSS upload failed: {e}")))?;
    let status = response.status();
    if !status.is_success() {
        let detail = response.text().await.unwrap_or_default();
        let excerpt: String = detail.chars().take(200).collect();
        return Err(remote_transfer_failed(format!(
            "OSS upload returned HTTP {}: {excerpt}",
            status.as_u16()
        )));
    }
    Ok(())
}

/// 从阻塞通道同步读取来自 HTTP 流的分块字节。
struct ChannelReader {
    rx: mpsc::Receiver<Result<Vec<u8>, io::Error>>,
    current: Vec<u8>,
    pos: usize,
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while self.pos >= self.current.len() {
            match self.rx.blocking_recv() {
                Some(Ok(bytes)) => {
                    self.current = bytes;
                    self.pos = 0;
                }
                Some(Err(err)) => return Err(err),
                None => return Ok(0),
            }
        }
        let available = &self.current[self.pos..];
        let take = available.len().min(buf.len());
        buf[..take].copy_from_slice(&available[..take]);
        self.pos += take;
        Ok(take)
    }
}

/// 把被控端拉取到的加密字节流（`Stream`）边解密、边解压、边校验 `original_bytes` 与 `sha256`，产出明文分块流。
fn decrypt_and_decompress_stream<S, B, E>(
    encrypted: S,
    key: [u8; 32],
    encoding: TransferEncoding,
    expected_original_bytes: u64,
    max_encrypted_bytes: u64,
    expected_sha256: String,
) -> impl Stream<Item = Result<Vec<u8>, io::Error>> + Send + 'static
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]> + Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    let (in_tx, in_rx) = mpsc::channel::<Result<Vec<u8>, io::Error>>(8);
    let (out_tx, out_rx) = mpsc::channel::<Result<Vec<u8>, io::Error>>(8);

    // 异步把 HTTP 响应流搬进阻塞读取端
    tokio::spawn(async move {
        let mut encrypted = encrypted;
        while let Some(item) = encrypted.next().await {
            let mapped = item
                .map(|b| b.as_ref().to_vec())
                .map_err(|e| io::Error::other(e.to_string()));
            if in_tx.send(mapped).await.is_err() {
                break;
            }
        }
    });

    // 在阻塞线程做同步 AEAD 解密 + 条件 zstd 解压 + 防压缩炸弹上限 & SHA256 核对
    tokio::task::spawn_blocking(move || {
        let reader = ChannelReader {
            rx: in_rx,
            current: Vec::new(),
            pos: 0,
        };
        let decryptor = ChunkDecryptReader::new(reader, &key, max_encrypted_bytes);
        let mut decoder: Box<dyn Read> = match encoding {
            TransferEncoding::Raw => Box::new(decryptor),
            TransferEncoding::Zstd => match zstd::stream::read::Decoder::new(decryptor) {
                Ok(decoder) => Box::new(decoder),
                Err(err) => {
                    let _ = out_tx.blocking_send(Err(err));
                    return;
                }
            },
        };

        let mut hasher = Sha256::new();
        let mut total_bytes = 0u64;
        let mut buf = vec![0u8; CRYPTO_CHUNK_BYTES];
        loop {
            match decoder.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let Some(next) = total_bytes.checked_add(n as u64) else {
                        let _ = out_tx.blocking_send(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "decompressed attachment size overflow",
                        )));
                        return;
                    };
                    if next > expected_original_bytes || next > MAX_ORIGINAL_FILE_BYTES {
                        let _ = out_tx.blocking_send(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "decompressed attachment exceeded declared size",
                        )));
                        return;
                    }
                    total_bytes = next;
                    hasher.update(&buf[..n]);
                    if out_tx.blocking_send(Ok(buf[..n].to_vec())).is_err() {
                        return;
                    }
                }
                Err(err) => {
                    let _ = out_tx.blocking_send(Err(err));
                    return;
                }
            }
        }

        if total_bytes != expected_original_bytes {
            let _ = out_tx.blocking_send(Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "attachment size mismatch: expected {expected_original_bytes} bytes, got {total_bytes}"
                ),
            )));
            return;
        }
        let actual_sha256 = hex_encode(&hasher.finalize());
        if actual_sha256 != expected_sha256 {
            let _ = out_tx.blocking_send(Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "attachment sha256 mismatch",
            )));
        }
    });

    futures::stream::unfold(out_rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

/// 控制端本机宿主：校验并准备远程会话附件（图片直接编成内容块，普通文件压缩加密后直传 OSS）。
pub(crate) async fn prepare_remote_attachments(
    controller: &Controller,
    store: &AttachmentStore,
    params: PrepareRemoteAttachmentsParams,
) -> Result<Value, RemoteError> {
    let (http, connection) = controller.attachment_context()?;
    let mut entries = Vec::with_capacity(params.attachments.len());
    for attachment in &params.attachments {
        let metadata = tokio::fs::metadata(&attachment.path)
            .await
            .map_err(|error| unreadable(&attachment.name, error))?;
        if !metadata.is_file() {
            return Err(unreadable(&attachment.name, "not a file"));
        }
        entries.push((attachment, image_media_type(attachment), metadata.len()));
    }
    let max_image_bytes = store.image_limits().max_image_bytes;
    if let Some((image, _, _)) = entries
        .iter()
        .find(|(_, media_type, size)| media_type.is_some() && *size > max_image_bytes)
    {
        return Err(RemoteError::new(
            "ftai-sessions/image-too-large",
            format!("image \"{}\" exceeds {max_image_bytes} bytes", image.name),
        )
        .with_details(json!({ "name": image.name, "limitBytes": max_image_bytes })));
    }
    if let Some((file, _, _)) = entries
        .iter()
        .find(|(_, media_type, size)| media_type.is_none() && *size > MAX_ORIGINAL_FILE_BYTES)
    {
        return Err(remote_file_too_large(&file.name, MAX_ORIGINAL_FILE_BYTES));
    }

    let mut prepared = Vec::with_capacity(entries.len());
    let mut uploaded_transfer_ids: Vec<String> = Vec::new();

    for (attachment, media_type, _) in entries {
        let name = if attachment.name.is_empty() {
            file_name(&attachment.path)
        } else {
            attachment.name.clone()
        };
        if let Some(media_type) = media_type {
            let data = tokio::fs::read(&attachment.path)
                .await
                .map_err(|error| unreadable(&attachment.name, error))?;
            let media_type = sniff_image_media_type(&data).unwrap_or(media_type);
            let data = STANDARD.encode(data);
            prepared.push(
                json!({ "type": "image", "mediaType": media_type, "data": data, "name": name }),
            );
            continue;
        }

        let src_path = attachment.path.clone();
        let display_name = name.clone();
        let encrypted_res = tokio::task::spawn_blocking(move || {
            encrypt_file_to_temp(
                &src_path,
                &display_name,
                MAX_ORIGINAL_FILE_BYTES,
                MAX_ENCRYPTED_FILE_BYTES,
            )
        })
        .await
        .map_err(|e| remote_transfer_failed(format!("encryption task panicked: {e}")))
        .and_then(|res| res);

        let encrypted = match encrypted_res {
            Ok(item) => item,
            Err(error) => {
                cleanup_transfers(
                    &http,
                    &connection,
                    &params.server_id,
                    &uploaded_transfer_ids,
                )
                .await;
                return Err(error);
            }
        };

        let presigned = match api::presign_attachment_upload(
            &http,
            &connection,
            &params.server_id,
            encrypted.encrypted_bytes,
        )
        .await
        {
            Ok(presigned) => presigned,
            Err(error) => {
                cleanup_transfers(
                    &http,
                    &connection,
                    &params.server_id,
                    &uploaded_transfer_ids,
                )
                .await;
                return Err(remote_transfer_failed(error.message));
            }
        };
        if let Some(server_max) = presigned.max_bytes
            && encrypted.encrypted_bytes > server_max
        {
            uploaded_transfer_ids.push(presigned.transfer_id);
            cleanup_transfers(
                &http,
                &connection,
                &params.server_id,
                &uploaded_transfer_ids,
            )
            .await;
            return Err(remote_file_too_large(&name, server_max));
        }
        uploaded_transfer_ids.push(presigned.transfer_id.clone());

        if let Err(error) = put_encrypted_file(
            &http,
            &presigned.upload_url,
            &presigned.headers,
            &encrypted.temp_file,
            encrypted.encrypted_bytes,
        )
        .await
        {
            cleanup_transfers(
                &http,
                &connection,
                &params.server_id,
                &uploaded_transfer_ids,
            )
            .await;
            return Err(error);
        }

        prepared.push(json!({
            "type": "remoteFile",
            "name": name,
            "transferId": presigned.transfer_id,
            "key": STANDARD.encode(encrypted.key),
            "encoding": encrypted.encoding,
            "originalBytes": encrypted.original_bytes,
            "encryptedBytes": encrypted.encrypted_bytes,
            "sha256": encrypted.sha256,
        }));
    }

    Ok(Value::Array(prepared))
}

/// 控制端主动清理已预签/已上传但本次发送取消或失败的临时 OSS 对象。
pub(crate) async fn cleanup_remote_attachments(
    controller: &Controller,
    params: CleanupRemoteAttachmentsParams,
) -> Result<Value, RemoteError> {
    let (http, connection) = controller.attachment_context()?;
    cleanup_transfers(&http, &connection, &params.server_id, &params.transfer_ids).await;
    Ok(Value::Null)
}

async fn cleanup_transfers(
    http: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
    transfer_ids: &[String],
) {
    for transfer_id in transfer_ids {
        if let Err(error) = api::delete_attachment(http, connection, server_id, transfer_id).await {
            tracing::warn!(
                server_id = %server_id,
                transfer_id = %transfer_id,
                error = %error,
                "remote-control: failed to delete temporary OSS attachment"
            );
        }
    }
}

/// 被控端宿主：按控制端经 E2E 通道送来的元数据，从 OSS 拉取密文、解密解压并落盘换回本会话 `receiptId`。
pub async fn import_remote_attachment(
    service: &RemoteControl,
    engine: &Engine,
    params: ImportAttachmentParams,
) -> Result<Value, RemoteError> {
    let (http, connection, server_id) = service.attachment_context()?;
    let staged =
        import_remote_attachment_with(&http, &connection, &server_id, engine, params).await;
    staged.map(|file| json!(file))
}

async fn import_remote_attachment_with(
    http: &reqwest::Client,
    connection: &FtaiConnection,
    server_id: &str,
    engine: &Engine,
    params: ImportAttachmentParams,
) -> Result<ftai_agent::uploads::StagedFile, RemoteError> {
    if params.original_bytes > MAX_ORIGINAL_FILE_BYTES {
        return Err(remote_file_too_large(&params.name, MAX_ORIGINAL_FILE_BYTES));
    }
    if params.encrypted_bytes == 0 || params.encrypted_bytes > MAX_ENCRYPTED_FILE_BYTES {
        return Err(remote_file_too_large(
            &params.name,
            MAX_ENCRYPTED_FILE_BYTES,
        ));
    }
    let key_bytes = STANDARD
        .decode(&params.key)
        .map_err(|_| remote_transfer_failed("invalid attachment key encoding"))?;
    let key: [u8; 32] = key_bytes
        .try_into()
        .map_err(|_| remote_transfer_failed("invalid attachment key length"))?;

    // 前置校验会话存在且非子 Agent，避免无效拉流
    engine.ensure_accepts_files(&params.session_id)?;

    let download_url =
        api::attachment_download_url(http, connection, server_id, &params.transfer_id)
            .await
            .map_err(|error| remote_transfer_failed(error.message))?;

    let result = async {
        let response = http
            .get(&download_url)
            .timeout(OSS_TRANSFER_TIMEOUT)
            .send()
            .await
            .map_err(|error| remote_transfer_failed(format!("OSS download failed: {error}")))?;
        let status = response.status();
        if !status.is_success() {
            return Err(remote_transfer_failed(format!(
                "OSS download returned HTTP {}",
                status.as_u16()
            )));
        }
        let plain_stream = decrypt_and_decompress_stream(
            response.bytes_stream(),
            key,
            params.encoding,
            params.original_bytes,
            params.encrypted_bytes,
            params.sha256.clone(),
        );
        engine
            .upload_file(&params.session_id, plain_stream, Some(&params.name))
            .await
    }
    .await;

    // 无论拉取/落盘成功还是失败，都通知服务端清理 OSS 临时对象（失败打日志，OSS 生命周期兜底）
    if let Err(error) =
        api::delete_attachment(http, connection, server_id, &params.transfer_id).await
    {
        tracing::warn!(
            server_id = %server_id,
            transfer_id = %params.transfer_id,
            error = %error,
            "remote-control: failed to delete consumed OSS attachment"
        );
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    use axum::body::Bytes;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{delete, get, post, put};
    use axum::{Json, Router};

    #[test]
    fn should_compress_skips_compressed_formats_and_compresses_text_logs() {
        assert!(should_compress(Path::new("/tmp/app.log")));
        assert!(should_compress(Path::new("/tmp/data.csv")));
        assert!(should_compress(Path::new("/tmp/report.json")));
        assert!(should_compress(Path::new("/tmp/archive.tar")));
        assert!(!should_compress(Path::new("/tmp/logs.tar.gz")));
        assert!(!should_compress(Path::new("/tmp/bundle.ZIP")));
        assert!(!should_compress(Path::new("/tmp/shot.png")));
        assert!(!should_compress(Path::new("/tmp/video.mp4")));
    }

    #[tokio::test]
    async fn encrypt_compress_and_decrypt_roundtrip_for_zstd_and_raw() {
        let dir = tempfile::tempdir().unwrap();
        // 高度可压缩日志（>200 KiB 跨多个 64 KiB 分块）
        let log_path = dir.path().join("broker.log");
        let log_content =
            "2026-12-21 ERROR component=router msg=connection reset by peer\n".repeat(4000);
        std::fs::write(&log_path, log_content.as_bytes()).unwrap();

        let prepared = encrypt_file_to_temp(
            &log_path,
            "broker.log",
            MAX_ORIGINAL_FILE_BYTES,
            MAX_ENCRYPTED_FILE_BYTES,
        )
        .unwrap();
        assert_eq!(prepared.encoding, TransferEncoding::Zstd);
        assert_eq!(prepared.original_bytes, log_content.len() as u64);
        // zstd 压缩后密文远小于原文
        assert!(prepared.encrypted_bytes < prepared.original_bytes / 10);

        let encrypted_bytes = std::fs::read(prepared.temp_file.path()).unwrap();
        assert_eq!(encrypted_bytes.len() as u64, prepared.encrypted_bytes);

        // 模拟被控端流式解密解压
        let chunks = encrypted_bytes
            .chunks(1024)
            .map(|c| Ok::<_, io::Error>(c.to_vec()))
            .collect::<Vec<_>>();
        let mut out_stream = Box::pin(decrypt_and_decompress_stream(
            futures::stream::iter(chunks),
            prepared.key,
            prepared.encoding,
            prepared.original_bytes,
            prepared.encrypted_bytes,
            prepared.sha256.clone(),
        ));
        let mut recovered = Vec::new();
        while let Some(part) = out_stream.next().await {
            recovered.extend_from_slice(&part.unwrap());
        }
        assert_eq!(recovered, log_content.as_bytes());

        // 已压缩后缀走 Raw 直传加密
        let gz_path = dir.path().join("logs.tar.gz");
        let gz_content = (0u8..=255).cycle().take(150_000).collect::<Vec<_>>();
        std::fs::write(&gz_path, &gz_content).unwrap();
        let prepared_raw = encrypt_file_to_temp(
            &gz_path,
            "logs.tar.gz",
            MAX_ORIGINAL_FILE_BYTES,
            MAX_ENCRYPTED_FILE_BYTES,
        )
        .unwrap();
        assert_eq!(prepared_raw.encoding, TransferEncoding::Raw);
        let raw_cipher = std::fs::read(prepared_raw.temp_file.path()).unwrap();
        let mut raw_stream = Box::pin(decrypt_and_decompress_stream(
            futures::stream::iter([Ok::<_, io::Error>(raw_cipher)]),
            prepared_raw.key,
            prepared_raw.encoding,
            prepared_raw.original_bytes,
            prepared_raw.encrypted_bytes,
            prepared_raw.sha256,
        ));
        let mut raw_recovered = Vec::new();
        while let Some(part) = raw_stream.next().await {
            raw_recovered.extend_from_slice(&part.unwrap());
        }
        assert_eq!(raw_recovered, gz_content);
    }

    #[tokio::test]
    async fn decrypt_rejects_tampered_and_truncated_ciphertext() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("notes.txt");
        let content = b"hello remote attachment".repeat(5000);
        std::fs::write(&file_path, &content).unwrap();
        let prepared = encrypt_file_to_temp(
            &file_path,
            "notes.txt",
            MAX_ORIGINAL_FILE_BYTES,
            MAX_ENCRYPTED_FILE_BYTES,
        )
        .unwrap();
        let cipher = std::fs::read(prepared.temp_file.path()).unwrap();

        // 篡改密文字节
        let mut tampered = cipher.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        let mut stream = Box::pin(decrypt_and_decompress_stream(
            futures::stream::iter([Ok::<_, io::Error>(tampered)]),
            prepared.key,
            prepared.encoding,
            prepared.original_bytes,
            prepared.encrypted_bytes,
            prepared.sha256.clone(),
        ));
        let mut had_err = false;
        while let Some(item) = stream.next().await {
            if item.is_err() {
                had_err = true;
                break;
            }
        }
        assert!(had_err, "tampered ciphertext must fail");

        // 截断密文
        let truncated = cipher[..cipher.len() - 10].to_vec();
        let mut stream = Box::pin(decrypt_and_decompress_stream(
            futures::stream::iter([Ok::<_, io::Error>(truncated)]),
            prepared.key,
            prepared.encoding,
            prepared.original_bytes,
            prepared.encrypted_bytes,
            prepared.sha256,
        ));
        let mut had_err = false;
        while let Some(item) = stream.next().await {
            if item.is_err() {
                had_err = true;
                break;
            }
        }
        assert!(had_err, "truncated ciphertext must fail");
    }

    #[tokio::test]
    async fn presign_oss_put_and_download_api_roundtrip() {
        #[derive(Default)]
        struct MockState {
            objects: Mutex<BTreeMap<String, Vec<u8>>>,
            deleted: Mutex<Vec<String>>,
            put_content_length: Mutex<Option<String>>,
            put_acl: Mutex<Option<String>>,
            base_url: Mutex<String>,
        }

        let state = Arc::new(MockState::default());
        let app = Router::new()
            .route(
                "/api/v1/desktop/remote/servers/{server_id}/attachments/presign",
                post(
                    |State(st): State<Arc<MockState>>,
                     AxumPath(_server_id): AxumPath<String>,
                     Json(_body): Json<Value>| async move {
                        let base = st.base_url.lock().unwrap().clone();
                        Json(json!({
                            "transfer_id": "drt-mock-1",
                            "upload_url": format!("{base}/oss/drt-mock-1"),
                            "method": "PUT",
                            "headers": {
                                "Content-Type": "application/octet-stream",
                                "x-oss-object-acl": "private"
                            },
                            "max_bytes": MAX_ENCRYPTED_FILE_BYTES
                        }))
                    },
                ),
            )
            .route(
                "/oss/{key}",
                put(
                    |State(st): State<Arc<MockState>>,
                     AxumPath(key): AxumPath<String>,
                     headers: HeaderMap,
                     body: Bytes| async move {
                        *st.put_content_length.lock().unwrap() = headers
                            .get("content-length")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        *st.put_acl.lock().unwrap() = headers
                            .get("x-oss-object-acl")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        st.objects.lock().unwrap().insert(key, body.to_vec());
                        StatusCode::OK
                    },
                ),
            )
            .route(
                "/oss/{key}",
                get(
                    |State(st): State<Arc<MockState>>, AxumPath(key): AxumPath<String>| async move {
                        match st.objects.lock().unwrap().get(&key).cloned() {
                            Some(bytes) => (StatusCode::OK, bytes),
                            None => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    },
                ),
            )
            .route(
                "/api/v1/desktop/remote/servers/{server_id}/attachments/{transfer_id}/download-url",
                post(
                    |State(st): State<Arc<MockState>>,
                     AxumPath((_server_id, transfer_id)): AxumPath<(String, String)>| async move {
                        let base = st.base_url.lock().unwrap().clone();
                        Json(json!({
                            "download_url": format!("{base}/oss/{transfer_id}")
                        }))
                    },
                ),
            )
            .route(
                "/api/v1/desktop/remote/servers/{server_id}/attachments/{transfer_id}",
                delete(
                    |State(st): State<Arc<MockState>>,
                     AxumPath((_server_id, transfer_id)): AxumPath<(String, String)>| async move {
                        st.objects.lock().unwrap().remove(&transfer_id);
                        st.deleted.lock().unwrap().push(transfer_id);
                        StatusCode::OK
                    },
                ),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        *state.base_url.lock().unwrap() = base_url.clone();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = reqwest::Client::new();
        let connection = FtaiConnection {
            base_url,
            user_id: "u1".into(),
            headers: Vec::new(),
        };

        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("sample.log");
        let original = b"line of remote log\n".repeat(3000);
        std::fs::write(&log_path, &original).unwrap();

        let prepared = encrypt_file_to_temp(
            &log_path,
            "sample.log",
            MAX_ORIGINAL_FILE_BYTES,
            MAX_ENCRYPTED_FILE_BYTES,
        )
        .unwrap();
        let presigned =
            api::presign_attachment_upload(&client, &connection, "drs-1", prepared.encrypted_bytes)
                .await
                .unwrap();
        put_encrypted_file(
            &client,
            &presigned.upload_url,
            &presigned.headers,
            &prepared.temp_file,
            prepared.encrypted_bytes,
        )
        .await
        .unwrap();

        // 核对 OSS PUT 携带精确 Content-Length 与私有 ACL
        assert_eq!(
            state.put_content_length.lock().unwrap().as_deref(),
            Some(prepared.encrypted_bytes.to_string().as_str())
        );
        assert_eq!(state.put_acl.lock().unwrap().as_deref(), Some("private"));

        // 拉取下载 URL 并流式解密还原
        let dl =
            api::attachment_download_url(&client, &connection, "drs-1", &presigned.transfer_id)
                .await
                .unwrap();
        let resp = client.get(&dl).send().await.unwrap();
        let mut stream = Box::pin(decrypt_and_decompress_stream(
            resp.bytes_stream(),
            prepared.key,
            prepared.encoding,
            prepared.original_bytes,
            prepared.encrypted_bytes,
            prepared.sha256,
        ));
        let mut recovered = Vec::new();
        while let Some(chunk) = stream.next().await {
            recovered.extend_from_slice(&chunk.unwrap());
        }
        assert_eq!(recovered, original);

        api::delete_attachment(&client, &connection, "drs-1", &presigned.transfer_id)
            .await
            .unwrap();
        assert_eq!(*state.deleted.lock().unwrap(), vec!["drt-mock-1"]);
    }
}
