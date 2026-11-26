import { describe, expect, test } from "vitest";
import { createDeliveryLog, historyPosition } from "@/services/rust/stream-consumer";
import type { SessionEvent } from "@/services/rust/session-events";

/** 对话流的交付位置（services/rust/stream-consumer.ts）：加载历史记下的位置，与流交付的位置交错时只前进不后退。 */

const event = (type: string, seq: number): SessionEvent => ({ type, seq, time: 0, data: { turn: 1 } }) as unknown as SessionEvent;

describe("加载历史的交付位置", () => {
  test("最后一轮还开着时带上它的 turn/start，结束了就不带", () => {
    expect(historyPosition([])).toBeUndefined();
    expect(historyPosition([event("turn/start", 0), event("user/message", 1)])).toEqual({ through: 1, openTurnSeq: 0 });
    expect(historyPosition([event("turn/start", 0), event("turn/end", 1), event("turn/start", 2), event("step/start", 3)])).toEqual({ through: 3, openTurnSeq: 2 });
    expect(historyPosition([event("turn/start", 0), event("turn/end", 1), event("agent/inbox/spliced", 2)])).toEqual({ through: 2 });
  });
});

describe("交付位置", () => {
  test("只前进不后退；through 相同时不被不带未结束轮次的位置盖掉", () => {
    const log = createDeliveryLog();
    expect(log.resumeAfter("s")).toBeUndefined();
    log.mark("s", { through: 7, openTurnSeq: 3 });
    expect(log.resumeAfter("s")).toBe(2);
    log.mark("s", { through: 6, openTurnSeq: 3 });
    log.mark("s", { through: 7 });
    expect(log.resumeAfter("s")).toBe(2);
    log.mark("s", { through: 9 });
    expect(log.resumeAfter("s")).toBe(9);
    log.mark("s", { through: 9, openTurnSeq: 8 });
    expect(log.resumeAfter("s")).toBe(7);
  });
});
