import { describe, expect, it } from "vitest";
import {
  FTAI_IMAGE_DRAG_TYPE,
  createChatImageDragRegistry,
  isChatImageDrag,
  isChatImageDragOver,
  isExternalFileDrag,
  resolveComposerDrop,
  type ChatImageDragRecord,
  type ChatImageDragSource,
  type DragDataReader,
} from "@/lib/chat-image-drag";

/**
 * 修 bug B2：对话里的图拖进输入框。
 * vitest 跑在 node 里没有 DOM，这里用假 DataTransfer 模拟 Chromium 的行为：
 * 类型名一律转小写、读不到的类型返回空串。
 */
function fakeDataTransfer(initial: Record<string, string> = {}) {
  const store = new Map<string, string>();
  for (const [type, value] of Object.entries(initial)) store.set(type.toLowerCase(), value);
  return {
    effectAllowed: "uninitialized",
    get types(): string[] {
      return [...store.keys()];
    },
    setData(type: string, value: string) {
      store.set(type.toLowerCase(), value);
    },
    getData(type: string): string {
      return store.get(type.toLowerCase()) ?? "";
    },
  };
}

/** 落下时的拖拽数据；Files 在真实 DataTransfer 里只出现在 types 中，getData 读不到内容。 */
function dropData(items: Record<string, string>, extraTypes: string[] = []): DragDataReader {
  const transfer = fakeDataTransfer(items);
  return {
    get types() {
      return [...transfer.types, ...extraTypes];
    },
    getData: (type: string) => transfer.getData(type),
  };
}

const SCREENSHOT: ChatImageDragSource = { kind: "dataUrl", dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
const READ_PREVIEW: ChatImageDragSource = { kind: "path", path: "/Users/demo/project/chart.png" };
const MESSAGE_ATTACHMENT: ChatImageDragSource = {
  kind: "path",
  path: "/Users/demo/.ftai/desktop/attachments/msg-1/0/photo.jpg",
};

const COMPOSER = { acceptImageAttachments: true };
/** 编辑已发消息的编辑框，或主输入框忙且不能排队：都不能加图片附件。 */
const NO_IMAGE_ATTACHMENTS = { acceptImageAttachments: false };

function record(dragId: string, source: ChatImageDragSource = SCREENSHOT): ChatImageDragRecord {
  return { dragId, source };
}

describe("拖拽记录：只认本窗口自己发起的拖拽", () => {
  it("开始拖时生成编号、写进 FtAi 标记，并在内存里记下编号与来源", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const transfer = fakeDataTransfer();

    const dragId = registry.start({ dataTransfer: transfer }, SCREENSHOT);

    expect(dragId).toBe("drag-1");
    expect(transfer.types).toContain(FTAI_IMAGE_DRAG_TYPE);
    expect(transfer.getData(FTAI_IMAGE_DRAG_TYPE)).toBe("drag-1");
    expect(registry.peek()).toEqual({ dragId: "drag-1", source: SCREENSHOT });
  });

  it("标记里只放编号，不把图片来源（本地路径、data: 地址）写进拖拽数据", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const transfer = fakeDataTransfer();

    registry.start({ dataTransfer: transfer }, READ_PREVIEW);

    expect(transfer.getData(FTAI_IMAGE_DRAG_TYPE)).not.toContain(READ_PREVIEW.path);
  });

  it("事件没有 dataTransfer 时不记录", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");

    expect(registry.start({ dataTransfer: null }, SCREENSHOT)).toBeNull();
    expect(registry.peek()).toBeNull();
  });

  it("落下时取出记录即作废，同一次拖拽不能被核对第二次", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);

    expect(registry.take()).toEqual({ dragId: "drag-1", source: SCREENSHOT });
    expect(registry.take()).toBeNull();
    expect(registry.peek()).toBeNull();
  });

  it("拖拽结束（含取消）即作废", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const dragId = registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);

    registry.end(dragId);

    expect(registry.peek()).toBeNull();
    expect(registry.take()).toBeNull();
  });

  it("同时只有一条有效记录：新的拖拽顶掉旧的", () => {
    const ids = ["drag-a", "drag-b"];
    const registry = createChatImageDragRegistry(() => ids.shift()!);
    registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);
    registry.start({ dataTransfer: fakeDataTransfer() }, READ_PREVIEW);

    expect(registry.peek()).toEqual({ dragId: "drag-b", source: READ_PREVIEW });
  });

  it("上一次拖拽迟到的结束不会作废新一次拖拽", () => {
    const ids = ["drag-a", "drag-b"];
    const registry = createChatImageDragRegistry(() => ids.shift()!);
    const first = registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);
    registry.start({ dataTransfer: fakeDataTransfer() }, READ_PREVIEW);

    registry.end(first);

    expect(registry.peek()).toEqual({ dragId: "drag-b", source: READ_PREVIEW });
  });

  it("默认编号每次都不同且不为空，外部猜不到", () => {
    const registry = createChatImageDragRegistry();
    const first = registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);
    const second = registry.start({ dataTransfer: fakeDataTransfer() }, SCREENSHOT);

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });
});

describe("resolveComposerDrop：判断一次拖放怎么处理", () => {
  it.each([
    ["浏览器截图（data: 地址）", SCREENSHOT],
    ["读图预览（原路径）", READ_PREVIEW],
    ["已发消息的图片附件（原路径）", MESSAGE_ATTACHMENT],
  ])("本窗口发起的%s → 图片附件，来源取内存记录", (_label, source) => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "drag-1" });

    expect(resolveComposerDrop(data, record("drag-1", source), COMPOSER)).toEqual({ kind: "image", source });
  });

  it("本窗口的图同时带着浏览器给的地址与 HTML 时，仍只加附件、不插文字", () => {
    const data = dropData({
      [FTAI_IMAGE_DRAG_TYPE]: "drag-1",
      "text/plain": "data:image/png;base64,iVBORw0KGgo=",
      "text/uri-list": "data:image/png;base64,iVBORw0KGgo=",
      "text/html": "<img src=\"data:image/png;base64,iVBORw0KGgo=\">",
    });

    expect(resolveComposerDrop(data, record("drag-1"), COMPOSER)).toEqual({ kind: "image", source: SCREENSHOT });
  });

  it("本窗口的图即使类型里出现 Files，也按图片附件处理，不交给文件拖放", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "drag-1" }, ["Files"]);

    expect(resolveComposerDrop(data, record("drag-1"), COMPOSER)).toEqual({ kind: "image", source: SCREENSHOT });
  });

  it("伪造标记：编号对不上 → 按纯文字处理", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "guessed-id", "text/plain": "看这张图" });

    expect(resolveComposerDrop(data, record("drag-1"), COMPOSER)).toEqual({ kind: "text", text: "看这张图" });
  });

  it("伪造标记：内存里没有记录 → 按纯文字处理", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "drag-1", "text/plain": "看这张图" });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "text", text: "看这张图" });
  });

  it("伪造标记里写本地路径 → 不加附件，标记内容不会被当成图片来源", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "/Users/demo/.ssh/id_rsa" });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "ignore" });
    expect(resolveComposerDrop(data, record("drag-1"), COMPOSER)).toEqual({ kind: "ignore" });
  });

  it("伪造标记：记录已在落下时被取走 → 再次落下按纯文字处理", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const transfer = fakeDataTransfer({ "text/plain": "看这张图" });
    registry.start({ dataTransfer: transfer }, SCREENSHOT);

    expect(resolveComposerDrop(transfer, registry.take(), COMPOSER)).toEqual({ kind: "image", source: SCREENSHOT });
    expect(resolveComposerDrop(transfer, registry.take(), COMPOSER)).toEqual({ kind: "text", text: "看这张图" });
  });

  it("伪造标记：拖拽已结束（含取消）→ 按纯文字处理", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const transfer = fakeDataTransfer({ "text/plain": "看这张图" });
    const dragId = registry.start({ dataTransfer: transfer }, SCREENSHOT);
    registry.end(dragId);

    expect(resolveComposerDrop(transfer, registry.take(), COMPOSER)).toEqual({ kind: "text", text: "看这张图" });
  });

  it("带 Files 的拖拽（Finder 拖文件）→ 交给现有文件拖放逻辑", () => {
    const data = dropData({}, ["Files"]);

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "files" });
  });

  it("伪造标记同时带 Files → 仍交给现有文件拖放逻辑，标记不起作用", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "guessed-id" }, ["Files"]);

    expect(resolveComposerDrop(data, record("drag-1"), COMPOSER)).toEqual({ kind: "files" });
  });

  it("带格式的文字 → 只取纯文字", () => {
    const data = dropData({
      "text/html": "<p><strong>贵州茅台</strong> 600519</p>",
      "text/plain": "贵州茅台 600519",
    });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "text", text: "贵州茅台 600519" });
  });

  it("链接 → 只插浏览器给出的纯文字", () => {
    const data = dropData({
      "text/uri-list": "https://example.com/report",
      "text/plain": "https://example.com/report",
    });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "text", text: "https://example.com/report" });
  });

  it("模型回复里的网络图片（没有 FtAi 标记）→ 不加附件，有地址文字就插地址文字", () => {
    const data = dropData({
      "text/uri-list": "https://example.com/chart.png",
      "text/html": "<img src=\"https://example.com/chart.png\">",
      "text/plain": "https://example.com/chart.png",
    });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "text", text: "https://example.com/chart.png" });
  });

  it("换行规整与粘贴一致：\\r\\n 与 \\r 都变成 \\n", () => {
    const data = dropData({ "text/plain": "第一行\r\n第二行\r第三行" });

    expect(resolveComposerDrop(data, null, COMPOSER)).toEqual({ kind: "text", text: "第一行\n第二行\n第三行" });
  });

  it("没有可用文字（只有 HTML / 地址列表，或纯文字为空）→ 忽略，不插任何东西", () => {
    expect(resolveComposerDrop(dropData({ "text/html": "<img src=\"https://example.com/a.png\">" }), null, COMPOSER))
      .toEqual({ kind: "ignore" });
    expect(resolveComposerDrop(dropData({ "text/uri-list": "https://example.com/a.png" }), null, COMPOSER))
      .toEqual({ kind: "ignore" });
    expect(resolveComposerDrop(dropData({ "text/plain": "" }), null, COMPOSER)).toEqual({ kind: "ignore" });
    expect(resolveComposerDrop(dropData({}), null, COMPOSER)).toEqual({ kind: "ignore" });
  });

  it.each([
    ["浏览器截图", SCREENSHOT],
    ["读图预览", READ_PREVIEW],
    ["已发消息的图片附件", MESSAGE_ATTACHMENT],
  ])("不能加附件时（编辑框、忙且不能排队）本窗口的%s一律忽略，也不退回插文字", (_label, source) => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "drag-1", "text/plain": "https://example.com/x.png" });

    expect(resolveComposerDrop(data, record("drag-1", source), NO_IMAGE_ATTACHMENTS)).toEqual({ kind: "ignore" });
  });

  it("编辑框里拖文字 → 只插纯文字", () => {
    const data = dropData({ "text/html": "<em>改一下</em>", "text/plain": "改一下" });

    expect(resolveComposerDrop(data, null, NO_IMAGE_ATTACHMENTS)).toEqual({ kind: "text", text: "改一下" });
  });

  it("编辑框里伪造标记 → 同样按纯文字处理", () => {
    const data = dropData({ [FTAI_IMAGE_DRAG_TYPE]: "guessed-id", "text/plain": "改一下" });

    expect(resolveComposerDrop(data, record("drag-1"), NO_IMAGE_ATTACHMENTS)).toEqual({ kind: "text", text: "改一下" });
  });

  it("编辑框里带 Files → 交给现有文件拖放逻辑（不改 Finder 拖文件行为）", () => {
    expect(resolveComposerDrop(dropData({}, ["Files"]), null, NO_IMAGE_ATTACHMENTS)).toEqual({ kind: "files" });
  });
});

describe("isChatImageDragOver：拖着本窗口的图经过输入框时是否高亮", () => {
  it("带 FtAi 标记、内存里有记录、可加附件 → 高亮", () => {
    expect(isChatImageDragOver([FTAI_IMAGE_DRAG_TYPE, "text/uri-list"], record("drag-1"), COMPOSER)).toBe(true);
  });

  it("内存里没有记录（伪造或已结束）→ 不高亮", () => {
    expect(isChatImageDragOver([FTAI_IMAGE_DRAG_TYPE], null, COMPOSER)).toBe(false);
  });

  it("不能加附件（编辑框、忙且不能排队）→ 不高亮", () => {
    expect(isChatImageDragOver([FTAI_IMAGE_DRAG_TYPE], record("drag-1"), NO_IMAGE_ATTACHMENTS)).toBe(false);
  });

  it("没有 FtAi 标记（文字、Finder 文件）→ 不高亮", () => {
    expect(isChatImageDragOver(["text/plain"], record("drag-1"), COMPOSER)).toBe(false);
    expect(isChatImageDragOver(["Files"], record("drag-1"), COMPOSER)).toBe(false);
  });
});

describe("isChatImageDrag / isExternalFileDrag：区分本窗口图片拖拽与外部文件拖放", () => {
  it("Windows 拖动对话内 <img> 同时出现 FtAi 标记与 Files → 归本窗口图片拖拽，不算外部文件拖放", () => {
    const types = [FTAI_IMAGE_DRAG_TYPE, "text/uri-list", "text/html", "Files"];
    expect(isChatImageDrag(types, record("drag-1"))).toBe(true);
    expect(isExternalFileDrag(types, record("drag-1"))).toBe(false);
  });

  it("系统文件拖入（只有 Files）→ 归外部文件拖放", () => {
    expect(isChatImageDrag(["Files"], null)).toBe(false);
    expect(isExternalFileDrag(["Files"], null)).toBe(true);
  });

  it("外部来源伪造 FtAi 标记同时带 Files（本窗口无活动记录）→ 仍按外部文件拖放处理", () => {
    const types = [FTAI_IMAGE_DRAG_TYPE, "Files"];
    expect(isChatImageDrag(types, null)).toBe(false);
    expect(isExternalFileDrag(types, null)).toBe(true);
  });
});

describe("拖起与落下两侧的约定：同一份拖拽数据从开始走到落下", () => {
  it("开始拖写下的标记，落下时能被核对成图片附件；拖拽结束后记录已清空", () => {
    const registry = createChatImageDragRegistry(() => "drag-1");
    const transfer = fakeDataTransfer();

    const dragId = registry.start({ dataTransfer: transfer }, READ_PREVIEW);
    expect(isChatImageDragOver(transfer.types, registry.peek(), COMPOSER)).toBe(true);
    expect(resolveComposerDrop(transfer, registry.take(), COMPOSER)).toEqual({ kind: "image", source: READ_PREVIEW });
    registry.end(dragId);

    expect(registry.peek()).toBeNull();
  });
});
