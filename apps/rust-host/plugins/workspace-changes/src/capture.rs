//! 文件工具改动前后的整文件副本，同 0.12 的 `capture.ts`：按内容的 SHA-1 存在会话的存储里，
//! 对比的两侧不受之后的改动影响，也不依赖 git。

use std::io::Read;
use std::path::{Path, PathBuf};

use sha1::{Digest, Sha1};

/// git 判断二进制时检查的字节数。
const BINARY_PROBE_BYTES: usize = 8000;

/// 一个路径的一侧。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Capture {
    /// 路径上没有文件。
    Absent,
    /// 超过上限的普通文件，内容不存。
    Oversized,
    /// 存下的副本，按内容的 SHA-1 命名。
    File { file: PathBuf, binary: bool },
}

/// 存下一个路径现在的内容。最多读 `max_bytes + 1` 字节：读的过程中文件变大也不多占内存。
/// 不是普通文件（目录等）时为 None；打不开（不是因为不存在）或副本写不进去时报错。
pub fn capture_file(
    absolute: &Path,
    directory: &Path,
    max_bytes: usize,
) -> std::io::Result<Option<Capture>> {
    let file = match std::fs::File::open(absolute) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(Capture::Absent));
        }
        Err(error) => return Err(error),
    };
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Ok(Some(Capture::Oversized));
    }
    store_content(&bytes, directory, max_bytes).map(Some)
}

/// 把给定的内容存成副本，规则同 [`capture_file`]（超过上限的不存、同样的内容只存一份）。
/// 数据导入把旧版改动记录还原出的内容也经这里存（导入不经文件工具，没有可读的文件）。
pub fn store_content(bytes: &[u8], directory: &Path, max_bytes: usize) -> std::io::Result<Capture> {
    if bytes.len() > max_bytes {
        return Ok(Capture::Oversized);
    }
    let digest = Sha1::digest(bytes);
    let name: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let file = directory.join(name);
    std::fs::create_dir_all(directory)?;
    // 不同路径、不同轮次的相同内容共用一份；已有的副本不动
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
    {
        Ok(mut handle) => std::io::Write::write_all(&mut handle, bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    Ok(Capture::File {
        file,
        binary: bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0),
    })
}

/// 两侧是否确定相同：都不存在算相同；两个副本按内容哈希比；超限的一侧没读内容，不认为与任何一侧相同。
pub fn same_capture(a: &Capture, b: &Capture) -> bool {
    match (a, b) {
        (Capture::Absent, Capture::Absent) => true,
        (Capture::File { file: left, .. }, Capture::File { file: right, .. }) => left == right,
        _ => false,
    }
}
