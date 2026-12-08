use std::io::{self, BufRead, Read, Write};
use std::path::Path;

pub mod identity;

// 宿主主流程：macOS 走 Unix socket，Windows 走 Named Pipe。
#[cfg(any(unix, windows))]
pub mod host_run;

// Windows Named Pipe 全双工流封装。
#[cfg(windows)]
pub mod pipe_win;

// 真实签名查询：macOS 走 Security 框架，Windows 走 WinVerifyTrust / CryptQueryObject。
#[cfg(target_os = "macos")]
pub mod system_signature;

#[cfg(target_os = "windows")]
pub mod system_signature_win;

/// 把 `browser-host.sock` 路径确定性地映射成 Windows Named Pipe 名称（`\\.\pipe\ftai-browser-host-<hash>`）。
///
/// 与 Electron 主进程 `apps/electron/main/browser/external/socket-path.ts` 使用完全相同的规范化与
/// 64 位 FNV-1a 哈希规则，确保不同 `FTAI_HOME`（正式版、开发版、走查目录）互不冲突且双端一致。
pub fn windows_pipe_name(socket_path: &Path) -> String {
    let raw = socket_path.to_string_lossy();
    if raw.starts_with(r"\\.\pipe\") || raw.starts_with("//./pipe/") {
        return raw.replace('/', "\\");
    }
    let normalized = raw.replace('/', "\\").to_lowercase();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normalized.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!(r"\\.\pipe\ftai-browser-host-{hash:016x}")
}

// 单帧上限：暂定值，没有实测性能依据。
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;

pub fn native_to_lines(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    loop {
        let mut header = [0; 4];
        // 仅帧边界上的 EOF 才是正常结束；半个长度头或正文必须作为截断处理。
        match input.read_exact(&mut header[..1]) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            result => result?,
        }
        input.read_exact(&mut header[1..])?;
        let length = u32::from_le_bytes(header) as usize;
        if length == 0 || length > MAX_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame_size_invalid",
            ));
        }
        let mut payload = vec![0; length];
        input.read_exact(&mut payload)?;
        // 两端都发紧凑 JSON。禁止裸换行跨过 NDJSON 边界，宿主本身不解析 JSON。
        if payload.contains(&b'\n') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame_contains_newline",
            ));
        }
        output.write_all(&payload)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

pub fn lines_to_native(mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    loop {
        let mut payload = Vec::new();
        // 读到上限再多两个字节即可判定超长，不能等无限长的恶意行耗尽内存。
        let read = (&mut input)
            .take((MAX_MESSAGE_BYTES + 2) as u64)
            .read_until(b'\n', &mut payload)?;
        if read == 0 {
            return Ok(());
        }
        let terminated = payload.last() == Some(&b'\n');
        if terminated {
            payload.pop();
        }
        if payload.is_empty() || payload.len() > MAX_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame_size_invalid",
            ));
        }
        if !terminated {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "frame_truncated",
            ));
        }
        output.write_all(&(payload.len() as u32).to_le_bytes())?;
        output.write_all(&payload)?;
        // Chrome 必须立即收到握手响应，不能等 stdout 缓冲区填满。
        output.flush()?;
    }
}
