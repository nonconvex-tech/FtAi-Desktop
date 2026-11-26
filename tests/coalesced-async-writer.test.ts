import { test, expect } from "vitest";
import { createCoalescedAsyncWriter } from "@/lib/coalesced-async-writer.ts"

/** 一次性闸门：`release()` 后 `reached` 兑现，用来让写入停在指定位置。 */
function barrier() {
  let release!: () => void
  const reached = new Promise<void>((resolve) => { release = resolve })
  return { reached, release }
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("高频 schedule 在节流窗口内只写一次", async () => {
  let writes = 0
  const writer = createCoalescedAsyncWriter<string>({
    delayMs: 10,
    async write() {
      writes += 1
    },
  })

  writer.schedule("session-1")
  writer.schedule("session-1")
  writer.schedule("session-1")
  expect(writes).toBe(0)

  await wait(25)
  expect(writes).toBe(1)
})

test("写入进行中产生的新变更会在下一窗口补写", async () => {
  let writes = 0
  let releaseFirst: (() => void) | undefined
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const writer = createCoalescedAsyncWriter<string>({
    delayMs: 10,
    async write() {
      writes += 1
      if (writes === 1) await firstPending
    },
  })

  writer.schedule("session-1")
  await wait(15)
  expect(writes).toBe(1)

  writer.schedule("session-1")
  writer.schedule("session-1")
  releaseFirst?.()
  await wait(25)

  expect(writes).toBe(2)
})

test("flush 会取消节流等待并立即写入最新状态", async () => {
  let writes = 0
  const writer = createCoalescedAsyncWriter<string>({
    delayMs: 50,
    async write() {
      writes += 1
    },
  })

  writer.schedule("session-1")
  await writer.flush("session-1")
  expect(writes).toBe(1)

  await wait(60)
  expect(writes).toBe(1)
})

test("暂停先排空旧快照，批次期间的 schedule/flush 只在释放后写最新值", async () => {
  const entered = barrier(), release = barrier()
  const snapshots: string[] = []
  let value = "before"
  const writer = createCoalescedAsyncWriter<string>({ delayMs: 1, async write() {
    snapshots.push(value)
    if (snapshots.length === 1) { entered.release(); await release.reached }
  } })
  const first = writer.flush("index")
  await entered.reached
  let paused = false
  const suspension = writer.suspend("index").then((resume) => { paused = true; return resume })
  value = "intermediate"
  writer.schedule("index")
  const waitingFlush = writer.flush("index")
  expect(paused).toBe(false)
  release.release()
  const resume = await suspension
  await wait(10)
  expect(snapshots).toEqual(["before"])
  value = "committed"
  resume(); resume()
  await Promise.all([first, waitingFlush])
  expect(snapshots).toEqual(["before", "committed"])
})

test("嵌套暂停都释放后才补写，另一个键不受阻塞", async () => {
  const writes: string[] = []
  const writer = createCoalescedAsyncWriter<string>({ delayMs: 1, async write(key) { writes.push(key) } })
  const resume1 = await writer.suspend("index"), resume2 = await writer.suspend("index")
  writer.schedule("index")
  await writer.flush("messages")
  resume1()
  await wait(10)
  expect(writes).toEqual(["messages"])
  resume2()
  await writer.flush("index")
  expect(writes).toEqual(["messages", "index"])
})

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
