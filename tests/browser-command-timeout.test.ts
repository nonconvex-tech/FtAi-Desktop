import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserCommandTimeoutError,
  withCommandTimeout,
} from "@shared/browser/agent/browser-command-timeout";

afterEach(() => {
  vi.useRealTimers();
});

describe("调试命令超时包装", () => {
  it("命令在时限内返回：原样交回结果，并清掉定时器", async () => {
    vi.useFakeTimers();
    const operation = new Promise((resolve) => setTimeout(() => resolve({ nodes: [] }), 30));

    const pending = withCommandTimeout(operation, 100, "Accessibility.getFullAXTree");
    await vi.advanceTimersByTimeAsync(30);

    await expect(pending).resolves.toStrictEqual({ nodes: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("到点仍未返回：以超时错误拒绝，带上命令名与时长", async () => {
    vi.useFakeTimers();
    const pending = withCommandTimeout(new Promise(() => {}), 100, "DOM.getBoxModel");
    const outcome = pending.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(100);
    const error = await outcome;

    expect(error).toBeInstanceOf(BrowserCommandTimeoutError);
    expect(error).toMatchObject({ method: "DOM.getBoxModel", timeoutMs: 100 });
  });

  it("命令自己先失败：原样抛出原错误，不包装成超时", async () => {
    vi.useFakeTimers();
    const original = new Error("target closed while handling command");
    const operation = Promise.reject(original);
    // 预先挂一个空处理，只为让测试本身不产生未处理拒绝；包装拿到的仍是一个已拒绝的 promise
    operation.catch(() => {});

    const pending = withCommandTimeout(operation, 100, "Runtime.evaluate");

    await expect(pending).rejects.toBe(original);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时之后命令才失败：迟到的失败被吞掉，不产生未处理的拒绝", async () => {
    vi.useFakeTimers();
    const late = new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error("target closed while handling command")), 200);
    });
    const outcome = withCommandTimeout(late, 100, "Runtime.evaluate").catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toBeInstanceOf(BrowserCommandTimeoutError);
    // 若包装没有接住迟到的拒绝，vitest 会把它作为未处理拒绝报成失败
    await vi.advanceTimersByTimeAsync(100);
  });
});
