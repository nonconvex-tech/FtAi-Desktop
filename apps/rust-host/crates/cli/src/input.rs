//! 终端里的输入。标准输入在一个单独的线程里读：tokio 的标准输入在运行时的阻塞线程池里读，运行时关闭时要等那次读返回，
//! 按 Ctrl-C 之后进程要等用户再敲一次回车才退出；单独的线程不拦着进程退出。

use std::io::{BufRead, IsTerminal};

use tokio::sync::mpsc;

/// 终端里输入的行。标准输入不是终端（systemd 起的）或已经读到结尾时，一直等不到。
pub struct Input {
    lines: Option<mpsc::UnboundedReceiver<String>>,
}

impl Input {
    pub fn new() -> Input {
        if !std::io::stdin().is_terminal() {
            return Input { lines: None };
        }
        let (sender, lines) = mpsc::unbounded_channel();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Input { lines: Some(lines) }
    }

    /// 不读标准输入。读输入的线程一起来就会把终端里提前敲好的内容（如一起粘贴的下一条命令）读走，用不着输入的命令不该起它。
    pub fn none() -> Input {
        Input { lines: None }
    }

    pub fn interactive(&self) -> bool {
        self.lines.is_some()
    }

    /// 读一行；不是终端或已经读到结尾时为 None。
    pub async fn read(&mut self) -> Option<String> {
        let line = self.lines.as_mut()?.recv().await;
        if line.is_none() {
            self.lines = None;
        }
        line
    }
}

/// 输入密钥时关掉终端回显，离开作用域时恢复，包括按 Ctrl-C 或被要求结束而中途返回。只关回显：回车照常换行（`ECHONL`），
/// Ctrl-C 照常产生信号。命令行只发 Linux 版，其他平台上不关。
pub struct Hidden {
    #[cfg(unix)]
    saved: Option<libc::termios>,
}

impl Hidden {
    pub fn new() -> Hidden {
        Hidden {
            #[cfg(unix)]
            saved: hide_echo(),
        }
    }
}

/// 关掉标准输入所在终端的回显，返回原来的设置；不是终端或设置失败时为 None，输入照常回显。
#[cfg(unix)]
fn hide_echo() -> Option<libc::termios> {
    let mut saved = std::mem::MaybeUninit::<libc::termios>::uninit();
    // SAFETY: tcgetattr 成功（返回 0）时填满传入的 termios，之后才读它
    if unsafe { libc::tcgetattr(libc::STDIN_FILENO, saved.as_mut_ptr()) } != 0 {
        return None;
    }
    let saved = unsafe { saved.assume_init() };
    let mut hidden = saved;
    hidden.c_lflag &= !libc::ECHO;
    hidden.c_lflag |= libc::ECHONL;
    // SAFETY: 传入的是刚取到的设置改过两个标志的副本
    (unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &hidden) } == 0).then_some(saved)
}

#[cfg(unix)]
impl Drop for Hidden {
    fn drop(&mut self) {
        if let Some(saved) = &self.saved {
            // SAFETY: 恢复 hide_echo 取到的原设置
            unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, saved) };
        }
    }
}
