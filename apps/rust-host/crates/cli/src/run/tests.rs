//! `ftai run` 的任务从命令行或 stdin 取。

use super::*;

#[test]
fn the_task_comes_from_the_command_line_or_stdin() {
    let args = |line: &[&str]| line.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let unread = || -> String { panic!("stdin should not be read") };
    assert_eq!(task(&args(&["a", "b"]), true, unread), Ok("a b".to_owned()));
    assert_eq!(
        task(&args(&["-"]), true, || "piped".to_owned()),
        Ok("piped".to_owned())
    );
    assert_eq!(
        task(&args(&[]), false, || "piped".to_owned()),
        Ok("piped".to_owned())
    );
    assert_eq!(task(&args(&[]), true, unread), Err(BadArgs::NoTask));
    assert_eq!(task(&args(&[" "]), true, unread), Err(BadArgs::EmptyTask));
    assert_eq!(
        task(&args(&[]), false, || "\n".to_owned()),
        Err(BadArgs::EmptyTask)
    );
}
