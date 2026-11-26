import { test, expect } from "vitest";
import {
  awaitWithControl,
  isAbortError,
  isAsyncTimeoutError,
} from "@/lib/async-control.ts"

test("底层请求不返回时，abort 会立即解除调用方等待", async () => {
  const controller = new AbortController()
  const never = new Promise<string>(() => {})
  const controlled = awaitWithControl(never, { signal: controller.signal })

  controller.abort()

  await expect(controlled).rejects.toSatisfy((error) => isAbortError(error))
})

test("abort 后底层请求迟到的失败不会变成未处理拒绝", async () => {
  const controller = new AbortController()
  let rejectSource: ((error: Error) => void) | undefined
  const source = new Promise<string>((_resolve, reject) => {
    rejectSource = reject
  })
  const controlled = awaitWithControl(source, { signal: controller.signal })

  controller.abort()
  await expect(controlled).rejects.toSatisfy((error) => isAbortError(error))
  rejectSource?.(new Error("late failure"))
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test("底层请求不返回时，看门狗会以超时结束", async () => {
  const never = new Promise<string>(() => {})

  await expect(awaitWithControl(never, { timeoutMs: 10 })).rejects.toSatisfy((error) => isAsyncTimeoutError(error))
})

test("底层请求正常完成时清理 abort 监听且返回原值", async () => {
  const controller = new AbortController()
  const result = await awaitWithControl(Promise.resolve("done"), {
    signal: controller.signal,
    timeoutMs: 100,
  })

  expect(result).toBe("done")
  controller.abort()
})
