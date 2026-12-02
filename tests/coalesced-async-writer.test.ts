import { test, expect } from "vitest";
import { createCoalescedAsyncWriter } from "@/lib/coalesced-async-writer.ts"

/** 一次性闸门：`release()` 后 `reached` 兑现，用来让写入停在指定位置。 */
function barrier() {
  let release!: () => void
  const reached = new Promise<void>((resolve) => { release = resolve })
  return { reached, release }
}

test("排空在途写入失败时取消暂停，后续正常保存可重试", async () => {
  const entered = barrier(), release = barrier()
  let calls = 0
  const writer = createCoalescedAsyncWriter<string>({ delayMs: 1, async write() {
    if (++calls === 1) { entered.release(); await release.reached; throw new Error("disk_failure") }
  } })
  const first = writer.flush("index")
  const firstRejected = expect(first).rejects.toThrow("disk_failure")
  await entered.reached
  const rejected = expect(writer.suspend("index")).rejects.toThrow("disk_failure")
  release.release()
  await Promise.all([firstRejected, rejected])
  await writer.flush("index")
  expect(calls).toBe(2)
})
