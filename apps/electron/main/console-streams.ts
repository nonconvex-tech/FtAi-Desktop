/**
 * 主进程的 stdout、stderr 只是给启动它的终端或启动器看的诊断输出；应用日志由 `ipc/logger.ipc.ts` 直写日志文件，不经它们。
 *
 * 启动器（开发 runner、走查与自动化脚本）先退出时，管道随之关闭。Node 往关闭的管道写入时在流上报 `EPIPE`（Windows 上也可能是
 * `EOF`）：`console.*` 只在写入的那一刻临时挂着错误监听，错误是之后才报的，没有监听就成了未捕获异常，Electron 弹出主进程
 * 错误框。这里给两个流各挂一个常驻的错误监听：出错后 Node 已把这个流销毁，
 * 之后的写入安静地失败，只报告一次，应用照常运行。
 */

export type ConsoleStreamName = "stdout" | "stderr";

/**
 * 给 stdout、stderr 挂上常驻的错误监听。
 * @param onClosed - 一个流第一次出错时调用（之后不再调用）。
 * @param streams - 要守着的两个流，缺省为本进程的。
 */
export function guardConsoleStreams(
  onClosed: (name: ConsoleStreamName, error: NodeJS.ErrnoException) => void,
  streams: Record<ConsoleStreamName, NodeJS.WritableStream> = process,
): void {
  for (const name of ["stdout", "stderr"] as const) {
    let reported = false;
    streams[name].on("error", (error: NodeJS.ErrnoException) => {
      if (reported) return;
      reported = true;
      onClosed(name, error);
    });
  }
}
