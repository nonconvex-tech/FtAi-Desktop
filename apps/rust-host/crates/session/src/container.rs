//! zstd 容器：文件是若干完整 zstd 帧首尾相接。第 0 帧只有会话头一行，之后每次追加一帧，内容是若干整行、以换行结尾；
//! 帧带校验和，不用字典，不用可跳过帧（同 0.12，0.12 遇到可跳过帧会当作损坏）。

use std::io::Read;

use zstd::stream::raw::CParameter;

/// 把若干行压成一帧。
pub fn frame(lines: &[String]) -> anyhow::Result<Vec<u8>> {
    let mut plain = String::new();
    for line in lines {
        plain.push_str(line);
        plain.push('\n');
    }
    let mut compressor = zstd::bulk::Compressor::new(zstd::DEFAULT_COMPRESSION_LEVEL)?;
    compressor.set_parameter(CParameter::ChecksumFlag(true))?;
    Ok(compressor.compress(plain.as_bytes())?)
}

/// 解出的内容：完整的行，以及末尾是否有残缺（进程在写最后一帧时崩溃）。
pub struct Decoded {
    pub lines: Vec<String>,
    pub torn: bool,
}

/// 逐帧解压整个文件。解到出错为止的完整行都保留；出错只当作尾部残缺（不区分中段损坏与尾部残缺，
/// 写入时遇到残缺一律拒绝，交给 0.12 修复，见 store.rs）。
pub fn decode(bytes: &[u8]) -> anyhow::Result<Decoded> {
    let mut decoder = zstd::stream::read::Decoder::new(bytes)?;
    let mut plain = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut torn = false;
    loop {
        match decoder.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => plain.extend_from_slice(&buffer[..read]),
            Err(_) => {
                torn = true;
                break;
            }
        }
    }
    let complete = plain
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |end| end + 1);
    torn |= complete != plain.len();
    let text = String::from_utf8(plain[..complete].to_vec())?;
    Ok(Decoded {
        lines: text.lines().map(str::to_owned).collect(),
        torn,
    })
}

/// 只解第一帧（会话头），列出会话时不必解整个文件。
pub fn decode_first_line(bytes: &[u8]) -> anyhow::Result<String> {
    let mut decoder = zstd::stream::read::Decoder::new(bytes)?.single_frame();
    let mut plain = Vec::new();
    decoder.read_to_end(&mut plain)?;
    let text = String::from_utf8(plain)?;
    let line = text
        .strip_suffix('\n')
        .ok_or_else(|| anyhow::anyhow!("header frame is not one line"))?;
    anyhow::ensure!(
        !line.contains('\n'),
        "header frame holds more than one line"
    );
    Ok(line.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_concatenate_and_decode_in_order() {
        let mut file = frame(&["{\"type\":\"session\"}".into()]).unwrap();
        file.extend(frame(&["a".into(), "b".into()]).unwrap());
        file.extend(frame(&["c".into()]).unwrap());
        assert_eq!(decode_first_line(&file).unwrap(), "{\"type\":\"session\"}");
        let decoded = decode(&file).unwrap();
        assert_eq!(decoded.lines, ["{\"type\":\"session\"}", "a", "b", "c"]);
        assert!(!decoded.torn);
    }

    #[test]
    fn torn_last_frame_keeps_complete_prefix() {
        let mut file = frame(&["h".into()]).unwrap();
        file.extend(frame(&["a".into()]).unwrap());
        let last = frame(&["b".into()]).unwrap();
        file.extend_from_slice(&last[..last.len() - 3]);
        let decoded = decode(&file).unwrap();
        // 残缺帧里已经解出的完整行也保留（同 0.12 的 recoveredTail），只是标为残缺
        assert_eq!(decoded.lines, ["h", "a", "b"]);
        assert!(decoded.torn);
    }
}
