import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_CREATE_CONCURRENCY,
  BROWSER_CREATE_TIMEOUT_MS,
  createBrowserCreateQueue,
} from "@/lib/browser/browser-create-queue";

const LIMIT = 3;
const TIMEOUT_MS = 10_000;

function createQueue() {
  return createBrowserCreateQueue({ limit: LIMIT, timeoutMs: TIMEOUT_MS });
}

/** 观察一个 acquire 是否已经拿到槽位，而不阻塞测试自身 */
function track(pending: Promise<() => void>) {
  const state = { settled: false, release: null as (() => void) | null };
  void pending.then((release) => {
    state.settled = true;
    state.release = release;
  });
  return state;
}

/** 让已经 resolve 的 Promise 有机会跑完回调 */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("BrowserCreateQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("并发未满时立即放行", async () => {
    const queue = createQueue();
    const slots = [track(queue.acquire(false)), track(queue.acquire(false)), track(queue.acquire(false))];
    await flush();
    expect(slots.every((slot) => slot.settled)).toBe(true);
  });

  it("并发已满时排队，等有人释放才轮到", async () => {
    const queue = createQueue();
    const first = track(queue.acquire(false));
    await flush();
    for (let i = 1; i < LIMIT; i++) void queue.acquire(false);
    await flush();

    const queued = track(queue.acquire(false));
    await flush();
    expect(queued.settled).toBe(false);

    first.release?.();
    await flush();
    expect(queued.settled).toBe(true);
  });

  it("按先来后到放行，不能让后来的插队", async () => {
    const queue = createQueue();
    const holders: Array<() => void> = [];
    for (let i = 0; i < LIMIT; i++) {
      void queue.acquire(false).then((release) => holders.push(release));
    }
    await flush();

    const earlier = track(queue.acquire(false));
    const later = track(queue.acquire(false));
    await flush();

    holders[0]();
    await flush();
    expect(earlier.settled).toBe(true);
    expect(later.settled).toBe(false);

    holders[1]();
    await flush();
    expect(later.settled).toBe(true);
  });

  it("抢占无视上限立即放行——用户当下要看的标签不排队", async () => {
    const queue = createQueue();
    for (let i = 0; i < LIMIT; i++) void queue.acquire(false);
    await flush();

    const preempt = track(queue.acquire(true));
    await flush();
    expect(preempt.settled).toBe(true);
  });

  it("抢占者也计入并发：它不释放，排队的一样得等", async () => {
    // 抢占的是等待，不是资源。不计数的话，一批新标签同时打开会把闸门冲垮。
    const queue = createQueue();
    const holders: Array<() => void> = [];
    for (let i = 0; i < LIMIT; i++) {
      void queue.acquire(false).then((release) => holders.push(release));
    }
    await flush();
    const preempt = track(queue.acquire(true));
    await flush();

    const queued = track(queue.acquire(false));
    await flush();
    expect(queued.settled).toBe(false);

    // 让出一个常规槽位，但此刻并发仍在上限之上（抢占者还占着）
    holders[0]();
    await flush();
    expect(queued.settled).toBe(false);

    preempt.release?.();
    await flush();
    expect(queued.settled).toBe(true);
  });

  it("释放函数幂等，重复调用不会凭空多放行几个", async () => {
    const queue = createQueue();
    const first = track(queue.acquire(false));
    await flush();
    for (let i = 1; i < LIMIT; i++) void queue.acquire(false);
    await flush();

    const queued = [track(queue.acquire(false)), track(queue.acquire(false))];
    await flush();

    first.release?.();
    first.release?.();
    first.release?.();
    await flush();
    // 三次调用只该腾出一个位置
    expect(queued[0].settled).toBe(true);
    expect(queued[1].settled).toBe(false);
  });

  it("加载卡死超过时限自动释放，队列不被一个页面堵死", async () => {
    const queue = createQueue();
    for (let i = 0; i < LIMIT; i++) void queue.acquire(false);
    await flush();

    const queued = track(queue.acquire(false));
    await flush();
    expect(queued.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(queued.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(queued.settled).toBe(true);
  });

  // 下面两条只关心超时语义，用单槽位队列隔离——多个槽位的定时器会在同一刻一起到期，
  // 那是测试脚手架的噪声，不是被测行为。
  it("超时释放之后加载事件才姗姗来迟，不能再腾一个位置出来", async () => {
    const queue = createBrowserCreateQueue({ limit: 1, timeoutMs: TIMEOUT_MS });
    const first = track(queue.acquire(false));
    await flush();
    const queued = [track(queue.acquire(false)), track(queue.acquire(false))];
    await flush();

    // 超时把 first 的槽位收走，队首递补
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(queued[0].settled).toBe(true);
    expect(queued[1].settled).toBe(false);

    // 迟到的 did-stop-loading 触发释放，此时槽位早已不属于它
    first.release?.();
    await flush();
    expect(queued[1].settled).toBe(false);
  });

  it("计时从拿到槽位起算，排队等待的时间不计入", async () => {
    // 否则排在后面的标签一拿到槽位就已经"超时"，闸门等于不存在
    const queue = createBrowserCreateQueue({ limit: 1, timeoutMs: TIMEOUT_MS });
    const holder = track(queue.acquire(false));
    await flush();

    const queued = track(queue.acquire(false));
    await flush();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    holder.release?.();
    await flush();
    expect(queued.settled).toBe(true);

    const later = track(queue.acquire(false));
    await flush();
    expect(later.settled).toBe(false);
    // 若计时从入队起算，queued 此刻只剩 1ms 额度；从拿到槽位起算则还剩满额
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(later.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(later.settled).toBe(true);
  });
});

describe("闸门参数", () => {
  it("并发 3、超时 10 秒，与约定一致", () => {
    expect(BROWSER_CREATE_CONCURRENCY).toBe(3);
    expect(BROWSER_CREATE_TIMEOUT_MS).toBe(10_000);
  });
});
