use std::io::{self, BufRead, Read, Write};

pub mod identity;

// 宿主主流程依赖 unix socket（macOS 上宿主只以 stdio 方式被 Chrome 拉起）。
#[cfg(unix)]
pub mod host_run;

// 真实签名查询走 macOS Security 框架；其他平台没有主流程，也不需要这一层。
#[cfg(target_os = "macos")]
pub mod system_signature;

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
