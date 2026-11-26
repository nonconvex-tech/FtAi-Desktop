import { test, expect } from "vitest";
import {
  annotationTextSlices,
  numberMessageAnnotations,
  nonMessageReferences,
} from "@/lib/chat-annotation.ts";
import {
  createFilePointerReference,
  createMessageReference,
} from "@/lib/chat-reference.ts";
import {
  CHAT_QUOTE_MENU_GAP_PX,
  annotationDockSide,
  createRafThrottle,
  quoteMenuPosition,
  quoteRangeAnchorRect,
  rectIntersectsViewport,
} from "@/lib/chat-quote-menu.ts";
import { resolveQuoteRangeSource } from "@/lib/chat-quote-selection.ts";

class FakeElement {
  readonly nodeType = 1;
  parentElement: FakeElement | null = null;
  childNodes: Array<FakeElement | FakeText> = [];
  private readonly attrs: Record<string, string>;

  constructor(attrs: Record<string, string> = {}) {
    this.attrs = attrs;
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  append<T extends FakeElement | FakeText>(child: T): T {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
}

class FakeText {
  readonly nodeType = 3;
  parentElement: FakeElement | null = null;
  childNodes: [] = [];
}

function messageElement(
  id: string,
  role: "user" | "assistant",
  segmentId = "content:html:0",
) {
  return new FakeElement({
    "data-quote-message-id": id,
    "data-quote-message-role": role,
    "data-quote-segment-id": segmentId,
  });
}

function fakeRange(args: {
  startContainer: FakeElement | FakeText;
  startOffset: number;
  endContainer: FakeElement | FakeText;
  endOffset: number;
}) {
  return args as unknown as Pick<
    Range,
    "startContainer" | "startOffset" | "endContainer" | "endOffset"
  >;
}

test("普通文本节点与富文本后代节点都能解析消息来源", () => {
  const assistant = messageElement("assistant-1", "assistant");
  const paragraph = assistant.append(new FakeElement());
  const strong = paragraph.append(new FakeElement());
  const text = strong.append(new FakeText());

  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: text,
    startOffset: 0,
    endContainer: text,
    endOffset: 1,
  }))).toStrictEqual({
    messageId: "assistant-1",
    role: "assistant",
    segmentId: "content:html:0",
  });
});

test("兼容 WebKit 把 Range 两端放在容器 child boundary", () => {
  const list = new FakeElement();
  list.append(messageElement("user-1", "user")).append(new FakeText());

  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: list,
    startOffset: 0,
    endContainer: list,
    endOffset: 1,
  }))).toStrictEqual({
    messageId: "user-1",
    role: "user",
    segmentId: "content:html:0",
  });
});

test("跨消息选区和非消息 UI 选区均被拒绝", () => {
  const userText = messageElement("user-1", "user").append(new FakeText());
  const assistantText = messageElement("assistant-1", "assistant").append(new FakeText());
  const toolbarText = new FakeElement().append(new FakeText());

  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: userText,
    startOffset: 0,
    endContainer: assistantText,
    endOffset: 1,
  }))).toBe(null);
  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: toolbarText,
    startOffset: 0,
    endContainer: toolbarText,
    endOffset: 1,
  }))).toBe(null);
});

test("时间和已处理状态不属于正文，同消息内被工具分开的正文也不能合并引用", () => {
  const message = new FakeElement();
  const firstBody = message.append(messageElement("assistant-1", "assistant"));
  const firstText = firstBody.append(new FakeText());
  const processedText = message.append(new FakeElement()).append(new FakeText());
  const secondBody = message.append(messageElement("assistant-1", "assistant"));
  const secondText = secondBody.append(new FakeText());
  const timeText = message.append(new FakeElement()).append(new FakeText());

  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: firstText,
    startOffset: 0,
    endContainer: processedText,
    endOffset: 1,
  }))).toBe(null);
  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: firstText,
    startOffset: 0,
    endContainer: secondText,
    endOffset: 1,
  }))).toBe(null);
  expect(resolveQuoteRangeSource(fakeRange({
    startContainer: secondText,
    startOffset: 0,
    endContainer: timeText,
    endOffset: 1,
  }))).toBe(null);
});

test("message annotations 按结构化顺序连续编号，删除中间项后统一重排", () => {
  const first = createMessageReference({
    messageId: "assistant-1",
    role: "assistant",
    content: "第一处",
  });
  const second = createMessageReference({
    messageId: "user-1",
    role: "user",
    content: "第二处",
  });
  const third = createMessageReference({
    messageId: "assistant-1",
    role: "assistant",
    content: "第三处",
  });
  const file = createFilePointerReference("/repo/README.md");
  const references = [first, file, second, third];

  expect(numberMessageAnnotations(references).map((item) => [item.reference.id, item.number])).toStrictEqual([[first.id, 1], [second.id, 2], [third.id, 3]]);
  expect(nonMessageReferences(references).map((item) => item.id)).toStrictEqual([file.id]);

  const afterDelete = references.filter((reference) => reference.id !== second.id);
  expect(numberMessageAnnotations(afterDelete).map((item) => [item.reference.id, item.number])).toStrictEqual([[first.id, 1], [third.id, 2]]);
});

test("annotation 文本锚点可跨富文本后代节点精确拆片，越界时拒绝猜测", () => {
  expect(annotationTextSlices([3, 4, 2], 2, 8)).toStrictEqual([
    { nodeIndex: 0, start: 2, end: 3 },
    { nodeIndex: 1, start: 0, end: 4 },
    { nodeIndex: 2, start: 0, end: 1 },
  ]);
  expect(annotationTextSlices([3, 4, 2], 2, 10)).toStrictEqual([]);
  expect(annotationTextSlices([3, 4, 2], 4, 4)).toStrictEqual([]);
});

test("浮层以首字符左缘定位，上方 8px，空间不足才翻到下方", () => {
  const above = quoteMenuPosition({
    anchor: { top: 100, bottom: 118, left: 42, right: 60 },
    menu: { width: 80, height: 28 },
    viewportWidth: 800,
    horizontalBounds: { left: 0, right: 800 },
  });
  expect(above).toStrictEqual({
    top: 100 - 28 - CHAT_QUOTE_MENU_GAP_PX,
    left: 42,
    placement: "above",
  });

  const below = quoteMenuPosition({
    anchor: { top: 20, bottom: 38, left: 42, right: 60 },
    menu: { width: 80, height: 28 },
    viewportWidth: 800,
    horizontalBounds: { left: 0, right: 800 },
  });
  expect(below).toStrictEqual({ top: 46, left: 42, placement: "below" });
});

test("引用浮层整体限制在 composer 的实际左右边界内", () => {
  const nearRightEdge = quoteMenuPosition({
    anchor: { top: 100, bottom: 118, left: 690, right: 706 },
    menu: { width: 80, height: 28 },
    viewportWidth: 1000,
    horizontalBounds: { left: 160, right: 720 },
  });
  expect(nearRightEdge.left).toBe(640);
  expect(nearRightEdge.left + 80).toBe(720);

  const nearLeftEdge = quoteMenuPosition({
    anchor: { top: 100, bottom: 118, left: 120, right: 136 },
    menu: { width: 80, height: 28 },
    viewportWidth: 1000,
    horizontalBounds: { left: 160, right: 720 },
  });
  expect(nearLeftEdge.left).toBe(160);
});

test("跨行选区跳过 WebKit 换行边界的零宽 rect，以首个实际字符左缘定位", () => {
  const anchor = quoteRangeAnchorRect([
    // WebKit 可能把上一行末端作为第一个 rect；有高度但宽度为零。
    { top: 20, bottom: 38, left: 420, right: 420, width: 0, height: 18 },
    { top: 40, bottom: 58, left: 72, right: 180, width: 108, height: 18 },
  ], { top: 20, bottom: 58, left: 72, right: 420, width: 348, height: 38 });

  expect(anchor).toStrictEqual({ top: 40, bottom: 58, left: 72, right: 180 });
});

test("滚动重定位按 RAF 合帧，滚出隐藏且滚回可恢复", () => {
  let queued: FrameRequestCallback | undefined;
  let callbackCount = 0;
  const throttle = createRafThrottle(
    () => { callbackCount += 1; },
    (callback) => {
      queued = callback;
      return 1;
    },
    () => { queued = undefined; },
  );

  throttle.schedule();
  throttle.schedule();
  expect(callbackCount).toBe(0);
  queued?.(0);
  expect(callbackCount).toBe(1);

  const viewport = { top: 100, bottom: 500, left: 0, right: 800 };
  expect(rectIntersectsViewport(
    { top: 40, bottom: 60, left: 20, right: 40 },
    viewport,
  )).toBe(false);
  expect(rectIntersectsViewport(
    { top: 140, bottom: 160, left: 20, right: 40 },
    viewport,
  )).toBe(true);

});

test("annotation 高亮压到 composer 时固定到底部，全部滚出视口顶部才固定到顶部", () => {
  const composerRect = { top: 500, bottom: 600, left: 100, right: 700 };
  const viewportTop = 80;

  // 任一 fragment 下沿压过 composer 顶部且横向重叠 → bottom；横向不重叠不算遮挡。
  expect(annotationDockSide([
    { top: 400, bottom: 418, left: 120, right: 200 },
    { top: 496, bottom: 514, left: 120, right: 200 },
  ], composerRect, viewportTop)).toBe("bottom");
  expect(annotationDockSide([
    { top: 496, bottom: 514, left: 720, right: 800 },
  ], composerRect, viewportTop)).toBe(null);

  // 向上滚动时必须等最后一个 fragment 也离开视口才脱锚到顶部。
  expect(annotationDockSide([
    { top: 40, bottom: 58, left: 120, right: 200 },
    { top: 60, bottom: 78, left: 120, right: 200 },
  ], composerRect, viewportTop)).toBe("top");
  expect(annotationDockSide([
    { top: 40, bottom: 58, left: 120, right: 200 },
    { top: 70, bottom: 88, left: 120, right: 200 },
  ], composerRect, viewportTop)).toBe(null);

  // 同时满足两侧时遮挡 composer 优先；没有 rect 时不脱锚。
  expect(annotationDockSide([
    { top: 40, bottom: 58, left: 120, right: 200 },
    { top: 496, bottom: 514, left: 120, right: 200 },
  ], composerRect, viewportTop)).toBe("bottom");
  expect(annotationDockSide([], composerRect, viewportTop)).toBe(null);
});
