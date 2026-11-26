//! 无头终端：按 shell 的输出维护屏幕与回滚区，重新接上的界面拿到一份能还原当前画面的字节流
//! （0.12 用 @xterm/headless 与它的 SerializeAddon）。
//!
//! 还原的写法：先逐行写回滚区（每行复位属性后换行），再换行把它们全部顶进界面的回滚区，最后清屏重画可见的屏幕、
//! 光标与输入模式。回滚区里折行的长行按显示的行分开写（界面改宽度时不会重新折回），备用屏（全屏程序）只还原
//! 当前画面。

/// 一块屏幕。
pub struct Screen {
    parser: vt100::Parser,
}

impl Screen {
    pub fn new(cols: u16, rows: u16, scrollback: usize) -> Screen {
        Screen {
            parser: vt100::Parser::new(rows, cols, scrollback),
        }
    }

    pub fn write(&mut self, data: &str) {
        self.parser.process(data.as_bytes());
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.parser.screen_mut().set_size(rows, cols);
    }

    /// 还原当前画面（含回滚区）的字节流。
    pub fn serialize(&mut self) -> String {
        let (rows, cols) = self.parser.screen().size();
        let screen = self.parser.screen_mut();
        // 回滚区的行数：滚到最上面时的偏移
        screen.set_scrollback(usize::MAX);
        let lines = screen.scrollback();
        let mut output = Vec::new();
        for offset in (1..=lines).rev() {
            // 偏移为 k 时可见区的第一行是回滚区的第 lines - k 行
            screen.set_scrollback(offset);
            output.push(b'\r');
            if let Some(row) = screen.rows_formatted(0, cols).next() {
                output.extend(row);
            }
            output.extend(b"\x1b[m\r\n");
        }
        screen.set_scrollback(0);
        if lines > 0 {
            // 回滚区的最后几行还在可见区里：再换行把它们顶进界面的回滚区
            output.extend(std::iter::repeat_n(
                b'\n',
                usize::from(rows.saturating_sub(1)),
            ));
        }
        output.extend(screen.state_formatted());
        String::from_utf8_lossy(&output).into_owned()
    }
}
