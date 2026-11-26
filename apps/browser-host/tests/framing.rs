use ftai_browser_host::{MAX_MESSAGE_BYTES, lines_to_native, native_to_lines};
use std::io::{self, BufReader, Cursor, Read};

fn frame(payload: &[u8]) -> Vec<u8> {
    let mut result = (payload.len() as u32).to_le_bytes().to_vec();
    result.extend_from_slice(payload);
    result
}

// 故意把长度头和 UTF-8 字节拆散，避免测试只验证 Cursor 一次读完的理想情况。
struct Fragmented(Cursor<Vec<u8>>);
impl Read for Fragmented {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let end = buf.len().min(1);
        self.0.read(&mut buf[..end])
    }
}

#[test]
fn native_frames_survive_fragmentation_and_coalescing() {
    let first = "{\"title\":\"中文\"}".as_bytes();
    let second = b"{\"id\":2}";
    let bytes = [frame(first), frame(second)].concat();
    let mut output = Vec::new();
    native_to_lines(Fragmented(Cursor::new(bytes)), &mut output).unwrap();
    assert_eq!(output, [first, b"\n", second, b"\n"].concat());
}

#[test]
fn lines_survive_fragmentation_and_coalescing() {
    let mut output = Vec::new();
    lines_to_native(
        BufReader::new(Fragmented(Cursor::new(
            b"{\"id\":1}\n{\"id\":2}\n".to_vec(),
        ))),
        &mut output,
    )
    .unwrap();
    assert_eq!(
        output,
        [frame(b"{\"id\":1}"), frame(b"{\"id\":2}")].concat()
    );
}

#[test]
fn rejects_oversized_native_header_before_allocating_payload() {
    let bytes = ((MAX_MESSAGE_BYTES + 1) as u32).to_le_bytes();
    assert_eq!(
        native_to_lines(Cursor::new(bytes), Vec::new())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
}

#[test]
fn rejects_oversized_line_without_newline() {
    let input = vec![b'x'; MAX_MESSAGE_BYTES + 1];
    assert_eq!(
        lines_to_native(Cursor::new(input), Vec::new())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
}

#[test]
fn accepts_exact_limit_in_both_directions() {
    let payload = vec![b'x'; MAX_MESSAGE_BYTES];
    let mut lines = Vec::new();
    native_to_lines(Cursor::new(frame(&payload)), &mut lines).unwrap();
    let mut output = Vec::new();
    lines_to_native(Cursor::new(lines), &mut output).unwrap();
    assert_eq!(output, frame(&payload));
}

#[test]
fn truncated_header_body_and_line_are_not_clean_eof() {
    for bytes in [vec![1, 0], vec![2, 0, 0, 0, b'{']] {
        assert_eq!(
            native_to_lines(Cursor::new(bytes), Vec::new())
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
    }
    assert_eq!(
        lines_to_native(Cursor::new(b"{}"), Vec::new())
            .unwrap_err()
            .kind(),
        io::ErrorKind::UnexpectedEof
    );
    native_to_lines(Cursor::new([]), Vec::new()).unwrap();
    lines_to_native(Cursor::new([]), Vec::new()).unwrap();
}
