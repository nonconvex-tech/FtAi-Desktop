import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessageRequest, ChatStreamEvent } from "@/services/chat.service";

/**
 * Rust 宿主版对话服务的停止与解绑（ChatStreamOptions），语义同 0.12 版：
 * 宿主连接换成桩，`session.follow` 先补上 afterSeq 之后的事件、当前这次模型调用已经推出的增量，再给运行状态、之后
 * 实时推送；增量留到这次调用落盘（`assistant/message`、`assistant/attempt`）或运行结束，同宿主的 LiveSession。
 */

type Event = Record<string, unknown> & { seq: number };

interface Follower {
  onItem: (item: unknown) => void;
  signal: AbortSignal | undefined;
  /** 连接断开：这条跟随以失败结束。 */
  fail: (error: Error) => void;
}

interface FakeSession {
  events: Event[];
  running: boolean;
  cancels: number;
  prompts: string[];
  prompt: () => Promise<unknown>;
  create: () => Promise<unknown>;
  /** `session.events` 读到日志之后等它才应答（模拟应答晚到）。 */
  history: Promise<void> | undefined;
  followers: Set<Follower>;
  /** 当前这次模型调用已经推出的增量。 */
  streaming: unknown[];
}

const host = vi.hoisted(() => ({ sessions: new Map<string, FakeSession>(), catalog: (_snapshot: unknown): void => {} }));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: { sessionId: string; requestId?: string }) => {
    const fake = host.sessions.get(params.sessionId)!;
    if (method === "session.create") return fake.create();
    if (method === "session.prompt") {
      fake.prompts.push(params.requestId!);
      return fake.prompt();
    }
    if (method === "session.cancel") fake.cancels += 1;
    if (method === "session.events") {
      const events = [...fake.events];
      await fake.history;
      return events;
    }
    return null;
  },
  // 同真实连接：推送在调用返回之后异步到达
  rustStream: async (_method: string, params: { sessionId: string; afterSeq: number }, onItem: (item: unknown) => void, signal?: AbortSignal) => {
    const fake = host.sessions.get(params.sessionId)!;
    await Promise.resolve();
    if (signal?.aborted === true) return;
    let fail = (_error: Error): void => {};
    const follower: Follower = { onItem, signal, fail: (error) => { fail(error); } };
    fake.followers.add(follower);
    const done = new Promise<void>((resolve, reject) => {
      fail = (error) => { fake.followers.delete(follower); reject(error); };
      signal?.addEventListener("abort", () => { fake.followers.delete(follower); resolve(); }, { once: true });
    });
    for (const event of fake.events) if (event.seq > params.afterSeq) onItem({ type: "event", event });
    for (const item of fake.streaming) onItem(item);
    onItem({ type: "status", running: fake.running });
    return done;
  },
  rustWatch: (method: string, _params: unknown, onItem: (item: unknown) => void) => {
    if (method === "catalog.watch") host.catalog = onItem;
    return () => {};
  },
}));

const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");
const { RustHostError } = await import("@/services/rust/rust-client");

function session(id: string, running = false): FakeSession {
  const fake: FakeSession = {
    events: [],
    running,
    cancels: 0,
    prompts: [],
    prompt: () => Promise.resolve(null),
    create: () => Promise.resolve(null),
    history: undefined,
    followers: new Set(),
    streaming: [],
  };
  host.sessions.set(id, fake);
  return fake;
}

/** 宿主写下一条事件：推给正在跟随的。 */
function append(fake: FakeSession, ...events: Event[]): void {
  for (const event of events) {
    fake.events.push(event);
    if (event.type === "assistant/message" || event.type === "assistant/attempt") fake.streaming = [];
    for (const follower of [...fake.followers]) follower.onItem({ type: "event", event });
  }
}

function setRunning(fake: FakeSession, running: boolean): void {
  fake.running = running;
  if (!running) fake.streaming = [];
  for (const follower of [...fake.followers]) follower.onItem({ type: "status", running });
}

/** 宿主推出一段增量：新的一次调用换掉上一次留着的。 */
function chunk(fake: FakeSession, attemptId: string, text: string, options: { type?: "text-delta" | "reasoning-delta"; step?: number; time?: number } = {}): void {
  const item = { type: "chunk", attemptId, turn: 1, step: options.step ?? 1, time: options.time ?? 20, chunk: { type: options.type ?? "text-delta", text } };
  if ((fake.streaming[0] as { attemptId?: string } | undefined)?.attemptId !== attemptId) fake.streaming = [];
  fake.streaming.push(item);
  for (const follower of [...fake.followers]) follower.onItem(item);
}

/** 到宿主的连接断开：正在跟随的都以 `disconnected` 失败。 */
function disconnect(fake: FakeSession): void {
  for (const follower of [...fake.followers]) follower.fail(new RustHostError("disconnected", "rust host connection closed"));
}

const turnStart = (seq: number, turn: number): Event => ({ type: "turn/start", seq, time: 0, data: { turn } });
const turnEnd = (seq: number, turn: number): Event => ({ type: "turn/end", seq, time: 99, data: { turn, reason: { kind: "completed" } } });
const userMessage = (seq: number, text: string, rpcId?: string): Event =>
  ({ type: "user/message", seq, time: 10, data: { role: "user", content: [{ type: "text", text }], source: { kind: "user", ...(rpcId === undefined ? {} : { rpcId }) } } });
const answer = (seq: number, turn: number, text: string, step = 1): Event => reply(seq, turn, [{ type: "text", text }], step);
const reply = (seq: number, turn: number, content: unknown[], step = 1): Event =>
  ({ type: "assistant/message", seq, time: 50, data: { turn, step, message: { content } } });

function request(sessionId: string, id = "m-1"): ChatMessageRequest {
  return { sessionId, clientUserMessageId: id, content: "hi", model: "m", providerName: "p", projectId: null, permissionMode: "default" } as ChatMessageRequest;
}

async function next(stream: AsyncGenerator<ChatStreamEvent>): Promise<ChatStreamEvent | null> {
  const result = await stream.next();
  return result.done === true ? null : result.value;
}

async function drain(stream: AsyncGenerator<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 交出的正文增量拼起来。 */
function streamedText(events: readonly ChatStreamEvent[]): string {
  return events.flatMap((event) => event.type === "text-delta" ? [event.delta] : []).join("");
}

beforeEach(() => {
  host.sessions.clear();
});

describe("解绑", () => {
  test("挂着的 next() 立即结束，不抛错，宿主照常运行，跟随的订阅撤掉", async () => {
    const fake = session("r1", true);
    append(fake, turnStart(1, 1));
    const detach = new AbortController();
    const stream = chat.followSession("r1", { detach: detach.signal });
    expect(await next(stream)).toMatchObject({ type: "turn-started" });
    const pending = stream.next();
    detach.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(fake.cancels).toBe(0);
    expect(fake.followers.size).toBe(0);
  });

  test("调用时已经解绑或停止：不提交、不停止，也不影响这个会话现有的消费方", async () => {
    const fake = session("r2", true);
    append(fake, turnStart(1, 1));
    const following = chat.followSession("r2");
    expect(await next(following)).toMatchObject({ type: "turn-started" });
    const detached = AbortSignal.abort();
    const stop = AbortSignal.abort();
    expect(await drain(chat.streamMessage(request("r2"), { detach: detached, stop }))).toEqual([]);
    expect(await drain(chat.followSession("r2", { detach: detached, stop }))).toEqual([]);
    // 只是调用时已经停止的发送与压缩同样不接手
    expect(await drain(chat.streamMessage(request("r2"), { stop }))).toEqual([]);
    expect(await drain(chat.streamCompact({ id: "r2" } as never, { stop }))).toEqual([]);
    expect(fake.prompts).toEqual([]);
    expect(fake.cancels).toBe(0);
    const pending = next(following);
    append(fake, answer(2, 1, "ok"));
    expect(await pending).toMatchObject({ type: "text-delta" });
    await following.return();
  });

  test("提交之前解绑：不再提交", async () => {
    const fake = session("r3");
    let created = (): void => {};
    fake.create = () => new Promise((resolve) => { created = () => resolve(null); });
    const detach = new AbortController();
    const stream = chat.streamMessage(request("r3"), { detach: detach.signal });
    const pending = stream.next();
    await flush();
    detach.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    created();
    await flush();
    expect(fake.prompts).toEqual([]);
  });

  test("提交发出之后解绑：只解绑，不重试，也不回调 onAccepted", async () => {
    const fake = session("r4");
    let accepted = (): void => {};
    fake.prompt = () => new Promise((resolve) => { accepted = () => resolve(null); });
    const onAccepted = vi.fn();
    const detach = new AbortController();
    const stream = chat.streamMessage({ ...request("r4"), onAccepted }, { detach: detach.signal });
    const pending = stream.next();
    await flush();
    expect(fake.prompts).toEqual(["m-1"]);
    detach.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    accepted();
    setRunning(fake, true);
    append(fake, turnStart(1, 1), userMessage(2, "hi", "m-1"), answer(3, 1, "ok"));
    await flush();
    expect(fake.prompts).toEqual(["m-1"]);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  test("onAccepted 还没完成时解绑：读取立即结束，不等回调；回调迟到完成后，接手的跟随从这一轮开头补放", async () => {
    const fake = session("r14");
    let settleCallback = (): void => {};
    const onAccepted = vi.fn(() => new Promise<void>((resolve) => { settleCallback = resolve; }));
    const detach = new AbortController();
    const sending = chat.streamMessage({ ...request("r14"), onAccepted }, { detach: detach.signal });
    const first = next(sending);
    await flush();
    setRunning(fake, true);
    append(fake, turnStart(1, 1), userMessage(2, "hi", "m-1"), answer(3, 1, "partial"));
    const started = await first;
    const pending = sending.next();
    await flush();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    detach.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(fake.followers.size).toBe(0);
    expect(fake.cancels).toBe(0);
    expect(chat.hasUnseenRun("r14")).toBe(true);

    const following = chat.followSession("r14");
    const replayed = next(following);
    settleCallback();
    expect(await replayed).toEqual(started);
    const rest = drain(following);
    await flush();
    append(fake, turnEnd(4, 1));
    setRunning(fake, false);
    expect((await rest).map((event) => event.type)).toEqual(["user-message", "text-delta", "text-settled", "done"]);
    expect(fake.prompts).toEqual(["m-1"]);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(chat.hasUnseenRun("r14")).toBe(false);
  });

  test("读取刚被唤醒就解绑：不交出唤醒它的事件，之后的跟随从这一轮开头补放", async () => {
    const fake = session("r15", true);
    append(fake, turnStart(1, 1));
    const detach = new AbortController();
    const stream = chat.followSession("r15", { detach: detach.signal });
    const started = await next(stream);
    const pending = stream.next();
    await flush();
    // 同一个调用栈里先来事件、再解绑：事件已经交给挂着的读取
    append(fake, answer(2, 1, "late"));
    detach.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(fake.followers.size).toBe(0);
    expect(fake.cancels).toBe(0);

    const replay = drain(chat.followSession("r15"));
    await flush();
    append(fake, turnEnd(3, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "text-delta", "text-settled", "done"]);
    expect(events[0]).toEqual(started);
    expect(events[1]).toMatchObject({ delta: "late" });
  });
});

describe("消息没写进对话", () => {
  const spliced = (seq: number, start: number, removedCount: number, rpcIds: string[]): Event =>
    ({ type: "agent/inbox/spliced", seq, time: 0, data: { target: "next-step", start, removedCount, inserted: rpcIds.map((rpcId) => ({ source: { kind: "user", rpcId }, content: [] })) } });

  test("一轮在第一步之前就被否决：宿主空闲后流自己结束", async () => {
    const fake = session("blocked");
    const events = drain(chat.streamMessage(request("blocked")));
    await flush();
    append(fake, spliced(1, 0, 0, ["m-1"]));
    setRunning(fake, true);
    append(fake, turnStart(2, 1), spliced(3, 0, 1, []), { ...turnEnd(4, 1), data: { turn: 1, reason: { kind: "blocked" } } });
    setRunning(fake, false);
    expect((await events).map((event) => event.type)).toEqual(["turn-started", "error"]);
  });

  test("加载历史时就停着的排队消息，之后轮到时被否决：照样带上它的内容", async () => {
    const fake = session("parked");
    append(fake, { type: "agent/inbox/spliced", seq: 1, time: 0, data: { target: "next-turn", start: 0, inserted: [{ source: { kind: "user", rpcId: "m-9" }, content: [{ type: "text", text: "parked" }] }] } });
    await chat.loadHistory({ id: "parked" } as never);
    fake.running = true;
    const events = drain(chat.followSession("parked"));
    await flush();
    append(fake, turnStart(2, 1), { type: "agent/inbox/spliced", seq: 3, time: 0, data: { target: "next-turn", start: 0, removedCount: 1, inserted: [] } }, { ...turnEnd(4, 1), data: { turn: 1, reason: { kind: "blocked" } } });
    setRunning(fake, false);
    expect((await events).at(-1)).toMatchObject({ type: "error", dropped: [{ clientUserMessageId: "m-9", input: { content: "parked" } }] });
  });

  test("消息回到队列、宿主已经空闲时停止：宿主不会再推来状态，流照样结束", async () => {
    const fake = session("requeued");
    const stop = new AbortController();
    const events = drain(chat.streamMessage(request("requeued"), { stop: stop.signal }));
    await flush();
    append(fake, spliced(1, 0, 0, ["m-1"]));
    setRunning(fake, true);
    append(fake, turnStart(2, 1), spliced(3, 0, 1, []), spliced(4, 0, 0, ["m-1"]), { ...turnEnd(5, 1), data: { turn: 1, reason: { kind: "aborted", reason: { kind: "hook" } } } });
    setRunning(fake, false);
    await flush();
    stop.abort();
    expect((await events).map((event) => event.type)).toEqual(["turn-started"]);
    expect(fake.cancels).toBe(1);
  });
});

describe("停止", () => {
  test("请宿主停下，流照常跟到回到空闲", async () => {
    const fake = session("r5", true);
    append(fake, turnStart(1, 1), { type: "step/start", seq: 2, time: 0, data: { turn: 1, step: 1 } });
    const stop = new AbortController();
    const stream = chat.followSession("r5", { stop: stop.signal });
    expect(await next(stream)).toMatchObject({ type: "turn-started" });
    stop.abort();
    await flush();
    expect(fake.cancels).toBe(1);
    const rest = drain(stream);
    append(fake, { ...turnEnd(3, 1), data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } } });
    setRunning(fake, false);
    expect((await rest).map((event) => event.type)).toEqual(["interrupted"]);
  });

  test("调用时已经停止：发送与压缩不提交，跟随照样请宿主停下", async () => {
    const fake = session("r6", true);
    const stop = AbortSignal.abort();
    expect(await drain(chat.streamMessage(request("r6"), { stop }))).toEqual([]);
    expect(await drain(chat.streamCompact({ id: "r6" } as never, { stop }))).toEqual([]);
    expect(fake.prompts).toEqual([]);
    const following = drain(chat.followSession("r6", { stop }));
    await flush();
    expect(fake.cancels).toBe(1);
    setRunning(fake, false);
    expect(await following).toEqual([]);
  });

  test("先停止再解绑：停止照常发出；解绑之后再停止不理会", async () => {
    const fake = session("r7", true);
    append(fake, turnStart(1, 1));
    const first = { stop: new AbortController(), detach: new AbortController() };
    const stream = chat.followSession("r7", { stop: first.stop.signal, detach: first.detach.signal });
    await next(stream);
    first.stop.abort();
    first.detach.abort();
    expect(await next(stream)).toBeNull();
    await flush();
    expect(fake.cancels).toBe(1);

    const second = { stop: new AbortController(), detach: new AbortController() };
    const again = chat.followSession("r7", { stop: second.stop.signal, detach: second.detach.signal });
    await next(again);
    second.detach.abort();
    second.stop.abort();
    expect(await next(again)).toBeNull();
    await flush();
    expect(fake.cancels).toBe(1);
  });
});

describe("消费方", () => {
  test("同一会话的新流接手：旧流按解绑结束，宿主照常运行", async () => {
    const fake = session("r8", true);
    append(fake, turnStart(1, 1));
    const old = chat.followSession("r8");
    await next(old);
    const pending = old.next();
    const taking = chat.followSession("r8");
    expect(await next(taking)).toMatchObject({ type: "turn-started", turnId: "r8:1" });
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(fake.cancels).toBe(0);
    await taking.return();
  });

  test("被接手的旧流很久以后才结束：不改接手方交完之后的状态", async () => {
    const fake = session("r16", true);
    append(fake, turnStart(1, 1));
    const old = chat.followSession("r16");
    // 旧流停在交出事件之后，消费方暂时不再读它
    await next(old);
    const taking = drain(chat.followSession("r16"));
    await flush();
    append(fake, turnEnd(2, 1));
    setRunning(fake, false);
    expect((await taking).map((event) => event.type)).toEqual(["turn-started", "done"]);
    expect(chat.hasUnseenRun("r16")).toBe(false);
    expect(await next(old)).toBeNull();
    expect(chat.hasUnseenRun("r16")).toBe(false);
  });

  test("会话之间互不影响", async () => {
    const a = session("r9a", true);
    const b = session("r9b", true);
    append(a, turnStart(1, 1));
    append(b, turnStart(1, 1));
    const detachA = new AbortController();
    const streamA = chat.followSession("r9a", { detach: detachA.signal });
    const streamB = chat.followSession("r9b");
    await next(streamA);
    await next(streamB);
    detachA.abort();
    expect(await next(streamA)).toBeNull();
    const pending = next(streamB);
    append(b, userMessage(2, "hi"), answer(3, 1, "ok"));
    expect(await pending).toMatchObject({ type: "user-message" });
    expect(a.cancels + b.cancels).toBe(0);
    await streamB.return();
  });

  test("发送中开始跟随：发送流结束，跟随从这一轮开头接手", async () => {
    const fake = session("r10");
    const sending = chat.streamMessage(request("r10"));
    const first = next(sending);
    await flush();
    setRunning(fake, true);
    append(fake, turnStart(1, 1), userMessage(2, "hi", "m-1"), answer(3, 1, "partial"));
    expect(await first).toMatchObject({ type: "turn-started", turnId: "r10:1" });
    const pending = sending.next();
    const following = chat.followSession("r10");
    const taken = next(following);
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(await taken).toMatchObject({ type: "turn-started", turnId: "r10:1" });
    const rest = drain(following);
    await flush();
    append(fake, turnEnd(4, 1));
    setRunning(fake, false);
    expect((await rest).map((event) => event.type)).toEqual(["user-message", "text-delta", "text-settled", "done"]);
  });

  test("压缩中开始跟随：压缩流结束，宿主照常压缩，跟随接着显示之后的运行", async () => {
    const fake = session("r11");
    append(fake, turnStart(1, 1), turnEnd(2, 1));
    await chat.loadHistory({ id: "r11" } as never);
    const compacting = chat.streamCompact({ id: "r11" } as never);
    const pending = compacting.next();
    await flush();
    setRunning(fake, true);
    const following = chat.followSession("r11");
    const taken = next(following);
    expect(await pending).toEqual({ done: true, value: undefined });
    await flush();
    append(fake, turnStart(3, 2), userMessage(4, "queued"), answer(5, 2, "ok"), turnEnd(6, 2));
    setRunning(fake, false);
    expect(await taken).toMatchObject({ type: "turn-started", turnId: "r11:2" });
    expect((await drain(following)).map((event) => event.type)).toEqual(["user-message", "text-delta", "text-settled", "done"]);
    expect(fake.cancels).toBe(0);
  });
});

describe("交付位置与补放", () => {
  test("没交完就解绑：下一次跟随从这一轮开头补放，包括解绑期间结束的部分，id 不变", async () => {
    const fake = session("r12", true);
    const detach = new AbortController();
    const stream = chat.followSession("r12", { detach: detach.signal });
    const first = next(stream);
    await flush();
    append(fake, turnStart(1, 1), userMessage(2, "hi"), answer(3, 1, "partial"));
    const delivered = await first;
    detach.abort();
    expect(await next(stream)).toBeNull();
    append(fake, turnEnd(4, 1));
    setRunning(fake, false);
    expect(chat.hasUnseenRun("r12")).toBe(true);
    const replay = await drain(chat.followSession("r12"));
    expect(replay.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(replay[0]).toEqual(delivered);
    expect(chat.hasUnseenRun("r12")).toBe(false);
  });

  test("交完的轮次不再补放", async () => {
    const fake = session("r13", true);
    const all = drain(chat.followSession("r13"));
    await flush();
    append(fake, turnStart(1, 1), userMessage(2, "hi"), answer(3, 1, "ok"), turnEnd(4, 1));
    setRunning(fake, false);
    expect((await all).map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(chat.hasUnseenRun("r13")).toBe(false);
    expect(await drain(chat.followSession("r13"))).toEqual([]);
  });
});

describe("运行中加载历史", () => {
  test("历史里只有用户输入：之后的跟随从轮首补放，交出剩下的输出与结束", async () => {
    const fake = session("f54-history", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    await chat.loadHistory({ id: "f54-history" } as never);
    const replay = drain(chat.followSession("f54-history"));
    await flush();
    append(fake, answer(3, 1, "remaining"), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(events[0]).toMatchObject({ turnId: "f54-history:1" });
    expect(streamedText(events)).toBe("remaining");
  });

  test("历史里已有前几步落盘的输出、这一步正在流式：补放落盘的几步与这次调用推出的增量，再接上之后的", async () => {
    const fake = session("h2", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"), answer(3, 1, "first "));
    chunk(fake, "a2", "sec", { step: 2 });
    await chat.loadHistory({ id: "h2" } as never);
    const replay = drain(chat.followSession("h2"));
    await flush();
    chunk(fake, "a2", "ond", { step: 2 });
    append(fake, answer(4, 1, "second", 2), turnEnd(5, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "text-delta", "text-delta", "text-settled", "done"]);
    expect(streamedText(events)).toBe("first second");
    expect(events.filter((event) => event.type === "text-delta").map((event) => event.itemId)).toEqual(["text:seq:3", "text:a2", "text:a2"]);
  });

  test("加载历史之后、跟随之前轮次结束：从轮首补放到结束，之后不再补放", async () => {
    const fake = session("h3", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    await chat.loadHistory({ id: "h3" } as never);
    append(fake, answer(3, 1, "all"), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await drain(chat.followSession("h3"));
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(await drain(chat.followSession("h3"))).toEqual([]);
  });

  test("加载历史与旧流的交付交错：旧流晚交的批次不让位置后退，接手的跟随从轮首补放", async () => {
    const fake = session("h4", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const old = chat.followSession("h4");
    expect(await next(old)).toMatchObject({ type: "turn-started" });
    // 旧流的消费方暂时不读，历史读到了它还没交出的地方；之后旧流交出前一批，最后一批留在它的缓冲里
    append(fake, answer(3, 1, "one "), answer(4, 1, "two", 2));
    await chat.loadHistory({ id: "h4" } as never);
    expect(await next(old)).toMatchObject({ type: "user-message" });
    expect(await next(old)).toMatchObject({ type: "text-delta", delta: "one " });

    const replay = drain(chat.followSession("h4"));
    expect(await next(old)).toBeNull();
    await flush();
    append(fake, turnEnd(5, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "text-delta", "text-settled", "done"]);
    expect(streamedText(events)).toBe("one two");
  });

  test("迟到的历史应答与被接手的旧流都不改接手方交完之后的位置", async () => {
    const fake = session("h5", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const old = chat.followSession("h5");
    await next(old);
    // 历史在轮次还开着时读出，应答等接手方交完才到
    let answerHistory = (): void => {};
    fake.history = new Promise((resolve) => { answerHistory = resolve; });
    const history = chat.loadHistory({ id: "h5" } as never);
    const taking = drain(chat.followSession("h5"));
    await flush();
    append(fake, answer(3, 1, "ok"), turnEnd(4, 1));
    setRunning(fake, false);
    expect((await taking).map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    answerHistory();
    await history;
    expect(await next(old)).toBeNull();
    expect(chat.hasUnseenRun("h5")).toBe(false);
    expect(await drain(chat.followSession("h5"))).toEqual([]);
  });
});

describe("停止之后", () => {
  test("出字前停止：交付位置越过这一轮，目录报回空闲后不算有没看过的运行；宿主再开新轮才算", async () => {
    const fake = session("r17");
    const unsubscribe = chat.onSessionRunning(() => {});
    const stop = new AbortController();
    const sending = drain(chat.streamMessage(request("r17"), { stop: stop.signal }));
    await flush();
    setRunning(fake, true);
    append(fake, turnStart(7, 1), userMessage(8, "hi", "m-1"));
    await flush();
    stop.abort();
    append(
      fake,
      { type: "assistant/attempt", seq: 20, time: 30, data: { turn: 1, step: 1, stream: [] } },
      { ...turnEnd(22, 1), data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } } },
    );
    setRunning(fake, false);
    await sending;
    expect(fake.cancels).toBe(1);
    host.catalog({ sessions: [], runs: [{ sessionId: "r17", running: false, turnStartSeq: 7 }] });
    expect(chat.hasUnseenRun("r17")).toBe(false);
    host.catalog({ sessions: [], runs: [{ sessionId: "r17", running: false, turnStartSeq: 23 }] });
    expect(chat.hasUnseenRun("r17")).toBe(true);
    unsubscribe();
  });
});

describe("生成中接手", () => {
  test("解绑后再跟随：补放这次调用已经推出的增量再接上后面的，正文与落盘一致，条目 id 不变", async () => {
    const fake = session("f54-suffix", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const detach = new AbortController();
    const old = chat.followSession("f54-suffix", { detach: detach.signal });
    await next(old);
    const pending = next(old);
    await flush();
    chunk(fake, "f54-attempt", "prefix ");
    expect(await pending).toMatchObject({ type: "user-message" });
    expect(await next(old)).toMatchObject({ type: "text-delta", itemId: "text:f54-attempt", delta: "prefix " });
    detach.abort();
    await old.return();
    const replay = drain(chat.followSession("f54-suffix"));
    await flush();
    chunk(fake, "f54-attempt", "suffix");
    append(fake, answer(3, 1, "prefix suffix"), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-delta", "text-settled", "done"]);
    expect(streamedText(events)).toBe("prefix suffix");
    expect(events.filter((event) => event.type === "text-delta").every((event) => event.itemId === "text:f54-attempt")).toBe(true);
  });

  test("解绑期间这次调用落盘、轮次结束：从落盘的回复补放全文", async () => {
    const fake = session("g2", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const detach = new AbortController();
    const old = chat.followSession("g2", { detach: detach.signal });
    await next(old);
    const pending = next(old);
    await flush();
    chunk(fake, "a1", "prefix ");
    expect(await pending).toMatchObject({ type: "user-message" });
    detach.abort();
    expect(await next(old)).toBeNull();
    chunk(fake, "a1", "suffix");
    append(fake, answer(3, 1, "prefix suffix"), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await drain(chat.followSession("g2"));
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(streamedText(events)).toBe("prefix suffix");
  });

  test("到宿主的连接断开后再跟随：从轮首补放，这次调用的增量不丢前缀", async () => {
    const fake = session("g3", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const first = chat.followSession("g3");
    await next(first);
    const pending = next(first);
    await flush();
    chunk(fake, "a1", "prefix ");
    expect(await pending).toMatchObject({ type: "user-message" });
    expect(await next(first)).toMatchObject({ type: "text-delta", delta: "prefix " });
    disconnect(fake);
    expect(await next(first)).toMatchObject({ type: "error" });
    expect(await next(first)).toBeNull();

    const replay = drain(chat.followSession("g3"));
    await flush();
    chunk(fake, "a1", "suffix");
    append(fake, answer(3, 1, "prefix suffix"), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-delta", "text-settled", "done"]);
    expect(streamedText(events)).toBe("prefix suffix");
    expect(fake.prompts).toEqual([]);
  });

  test("思考条目：补放的增量沿用条目 id 与第一段推出的时刻，定稿同从头跟随", async () => {
    const fake = session("g4", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const detach = new AbortController();
    const old = chat.followSession("g4", { detach: detach.signal });
    await next(old);
    const pending = next(old);
    await flush();
    chunk(fake, "a1", "think", { type: "reasoning-delta", time: 15 });
    expect(await pending).toMatchObject({ type: "user-message" });
    expect(await next(old)).toMatchObject({ type: "reasoning-delta", itemId: "reasoning:a1", startedAt: 15 });
    chunk(fake, "a1", "Hel", { time: 30 });
    detach.abort();
    expect(await next(old)).toBeNull();

    const replay = drain(chat.followSession("g4"));
    await flush();
    chunk(fake, "a1", "lo", { time: 40 });
    append(fake, reply(3, 1, [{ type: "reasoning", text: "think" }, { type: "text", text: "Hello" }]), turnEnd(4, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "reasoning-delta", "text-delta", "text-delta", "reasoning-full", "text-settled", "done"]);
    expect(events[2]).toMatchObject({ itemId: "reasoning:a1", delta: "think", startedAt: 15 });
    expect(events[5]).toMatchObject({ itemId: "reasoning:a1", text: "think", startedAt: 15, endedAt: 50 });
    expect(streamedText(events)).toBe("Hello");
  });

  test("重试之后接手：不补放被撤掉的那次调用的增量", async () => {
    const fake = session("g5", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const detach = new AbortController();
    const old = chat.followSession("g5", { detach: detach.signal });
    await next(old);
    const pending = next(old);
    await flush();
    chunk(fake, "a1", "draft");
    expect(await pending).toMatchObject({ type: "user-message" });
    detach.abort();
    expect(await next(old)).toBeNull();
    append(
      fake,
      { type: "assistant/attempt", seq: 3, time: 30, data: { turn: 1, step: 1, stream: [] } },
      { type: "llm/retry", seq: 4, time: 31, data: { turn: 1, step: 1, retry: 1, maxRetries: 5, mode: "normal", failure: { message: "upstream failed", code: "SERVER" } } },
    );
    chunk(fake, "a2", "fin");

    const replay = drain(chat.followSession("g5"));
    await flush();
    chunk(fake, "a2", "al");
    append(fake, answer(5, 1, "final"), turnEnd(6, 1));
    setRunning(fake, false);
    const events = await replay;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "retrying", "text-delta", "text-delta", "text-settled", "done"]);
    expect(events[2]).toMatchObject({ discardItemIds: [] });
    expect(streamedText(events)).toBe("final");
    expect(events.filter((event) => event.type === "text-delta").every((event) => event.itemId === "text:a2")).toBe(true);
  });

  test("轮次落盘失败经 session.follow 推 error 时立即结束流并带出错误码", async () => {
    const fake = session("err1", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const running = drain(chat.followSession("err1"));
    await flush();
    for (const follower of [...fake.followers]) {
      follower.onItem({ type: "error", code: "DISK_FULL", message: "No space left on device (os error 28)" });
    }
    setRunning(fake, false);
    const events = await running;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "error"]);
    expect(events[2]).toEqual({
      type: "error",
      error: { type: "failure", code: "DISK_FULL", message: "No space left on device (os error 28)" },
    });
  });

  test("宿主回到空闲却未写出 turn/end 时兜底结束流，不让界面卡死在生成中", async () => {
    const fake = session("err2", true);
    append(fake, turnStart(1, 1), userMessage(2, "hi"));
    const running = drain(chat.followSession("err2"));
    await flush();
    setRunning(fake, false);
    const events = await running;
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "error"]);
    expect(events[2]).toMatchObject({ type: "error", error: { type: "failure", code: "UNKNOWN" } });
  });
});
