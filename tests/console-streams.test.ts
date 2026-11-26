import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { guardConsoleStreams } from "../apps/electron/main/console-streams";

/**
 * 主进程的 stdout、stderr 的管道关了之后再写（启动器先退出）：只报告一次，
 * 不成为未捕获异常（apps/electron/main/console-streams.ts）。用真的管道：子进程关掉自己的 stdin 但不退出（退出时 Node 会
 * 先销毁写端，就报不出 EPIPE），父进程这一端的写端就与这时主进程的 stdout 是同一种流。
 */
describe("guardConsoleStreams", () => {
  it("管道关了之后照常写：报告一次，不抛未捕获异常", async () => {
    const reader = spawn(process.execPath, ["-e", "require('fs').closeSync(0); process.send('closed'); setTimeout(() => {}, 10000)"], {
      stdio: ["pipe", "ignore", "ignore", "ipc"],
    });
    onTestFinished(() => { reader.kill(); });
    await once(reader, "message");
    const stdout = reader.stdin!;
    const onClosed = vi.fn();
    guardConsoleStreams(onClosed, { stdout, stderr: new PassThrough() });

    // 同 console.info：写入本身不抛，错误随后在流上报出
    for (let i = 0; i < 20 && onClosed.mock.calls.length === 0; i++) {
      stdout.write("line\n");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(onClosed).toHaveBeenCalledTimes(1);
    const [name, error] = onClosed.mock.calls[0]! as [string, NodeJS.ErrnoException];
    expect(name).toBe("stdout");
    // Windows 上读端关闭也可能报 EOF
    expect(["EPIPE", "EOF"]).toContain(error.code);

    // 之后再写安静地失败，不再报告
    stdout.write("after\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});
