/**
 * 对话里的图拖进输入框（修 bug B2）。
 *
 * 输入框是 contenteditable，不接管拖放时浏览器会把 <img> 或带格式的 HTML 原样插进正文。
 * 这里集中定义「一次拖放落到输入框上该怎么处理」的规则：
 * - 本窗口对话里的三种图（浏览器截图、读图预览、已发消息的图片附件）→ 图片附件；
 * - 带 Files 的系统文件拖拽 → 交给现有 Finder 文件拖放逻辑；
 * - 其余一律只插纯文字，规则同粘贴。
 */

/** 对话里的图拖起来时带的自定义类型，标出「这是 FtAi 自己的图」。 */
export const FTAI_IMAGE_DRAG_TYPE = "application/x-ftai-image";

/** 拖起来的图从哪来：浏览器截图只有 data: 地址；读图预览与消息附件有本地原路径。 */
export type ChatImageDragSource =
  | { kind: "dataUrl"; dataUrl: string }
  | { kind: "path"; path: string };

/** 本窗口发起的一次拖拽：一次性编号 + 图片来源，只存在渲染进程内存里。 */
export interface ChatImageDragRecord {
  readonly dragId: string;
  readonly source: ChatImageDragSource;
}

/** 拖拽开始时写数据用到的最小接口；node 测试用假对象代替 DataTransfer。 */
export interface DragDataWriter {
  setData(type: string, data: string): void;
  effectAllowed?: string;
}

/** 落下时读数据用到的最小接口。 */
export interface DragDataReader {
  readonly types: readonly string[];
  getData(type: string): string;
}

export interface ChatImageDragRegistry {
  /** 开始拖：生成一次性编号、写标记、记下来源，返回编号；没有 dataTransfer 时返回 null。 */
  start(event: { dataTransfer: DragDataWriter | null }, source: ChatImageDragSource): string | null;
  /** 拖拽结束（含取消）：编号对得上才作废。 */
  end(dragId: string | null): void;
  /** 当前有效记录，不作废（拖到输入框上方判断高亮用）。 */
  peek(): ChatImageDragRecord | null;
  /** 落下时取出当前记录并作废，同一次拖拽只能被核对一次。 */
  take(): ChatImageDragRecord | null;
}

/**
 * 拖拽记录。为什么要核对编号：拖拽数据谁都能写——内置浏览器里的网页、其他程序都可以带上
 * 同名类型、在里面写一个本地路径，如果按标记内容取图，就等于让外部决定把哪个本地文件当附件发给模型。
 * 所以标记里只放一次性随机编号，图片来源只存在本窗口内存；落下时编号对得上才认，
 * 来源一律取内存里的那份。拖拽结束（含取消）或落下核对后即作废，防止事后重放。
 */
export function createChatImageDragRegistry(
  newDragId: () => string = () => crypto.randomUUID(),
): ChatImageDragRegistry {
  // 同一窗口同一时刻只可能有一次拖拽，只留一条记录，新的直接顶掉旧的。
  let active: ChatImageDragRecord | null = null;

  return {
    start(event, source) {
      const transfer = event.dataTransfer;
      if (!transfer) return null;
      const dragId = newDragId();
      transfer.setData(FTAI_IMAGE_DRAG_TYPE, dragId);
      // 落进输入框是「复制成附件」，原图不动。
      transfer.effectAllowed = "copy";
      active = { dragId, source };
      return dragId;
    },
    end(dragId) {
      if (dragId && active?.dragId === dragId) active = null;
    },
    peek() {
      return active;
    },
    take() {
      const taken = active;
      active = null;
      return taken;
    },
  };
}

/** 渲染进程内唯一的拖拽记录；三种图与两个编辑器共用。 */
export const chatImageDrag: ChatImageDragRegistry = createChatImageDragRegistry();

/** 一次拖放落到输入框上该怎么处理。 */
export type ComposerDropAction =
  | { kind: "image"; source: ChatImageDragSource }
  | { kind: "text"; text: string }
  /** 带 Files 的拖拽：交给现有 Finder 文件拖放逻辑（useChatFileDrop），这里不接手。 */
  | { kind: "files" }
  | { kind: "ignore" };

export interface ComposerDropOptions {
  /** 主输入框且当前可加附件时为 true；编辑已发消息、或忙且不能排队时为 false。 */
  acceptImageAttachments: boolean;
}

function hasType(types: readonly string[], type: string): boolean {
  const wanted = type.toLowerCase();
  return types.some((candidate) => candidate.toLowerCase() === wanted);
}

/**
 * 判定顺序：
 * 1. 带 FtAi 标记且编号与内存记录一致 → 本窗口的图：能加附件就加，加不了直接忽略
 *    （不退回插浏览器顺带给的地址文字，否则截图会变成一长串 data: 文本）；
 *    编号核对通过时即使类型里有 Files 也按图处理。
 * 2. 带 Files → 系统给的真实文件，交现有文件拖放；伪造标记不影响这一步。
 * 3. 其余只取 text/plain，换行规整同粘贴；为空则忽略。
 */
export function resolveComposerDrop(
  data: DragDataReader,
  activeDrag: ChatImageDragRecord | null,
  options: ComposerDropOptions,
): ComposerDropAction {
  if (activeDrag && hasType(data.types, FTAI_IMAGE_DRAG_TYPE)
    && data.getData(FTAI_IMAGE_DRAG_TYPE) === activeDrag.dragId) {
    return options.acceptImageAttachments ? { kind: "image", source: activeDrag.source } : { kind: "ignore" };
  }
  if (hasType(data.types, "Files")) return { kind: "files" };
  const text = data.getData("text/plain").replace(/\r\n?/g, "\n");
  return text ? { kind: "text", text } : { kind: "ignore" };
}

/**
 * 是否为本窗口发起的对话图片拖拽（dragenter / dragover 期间读不到标记内容，只能看 types 与内存记录）。
 * Windows 的 Chromium 拖动 DOM <img> 时会额外在 types 里塞入 "Files"，外层整页文件拖放需据此排除本窗口图片。
 */
export function isChatImageDrag(
  types: readonly string[],
  activeDrag: ChatImageDragRecord | null,
): boolean {
  return activeDrag !== null && hasType(types, FTAI_IMAGE_DRAG_TYPE);
}

/**
 * 是否为外部系统文件拖放（带 Files 且不是本窗口自己拖起的对话图片）。
 * 若外部来源伪造了 FTAI_IMAGE_DRAG_TYPE，因本窗口未发起拖拽（activeDrag 为 null），仍按外部文件处理。
 */
export function isExternalFileDrag(
  types: readonly string[],
  activeDrag: ChatImageDragRecord | null,
): boolean {
  return hasType(types, "Files") && !isChatImageDrag(types, activeDrag);
}

/** 拖着本窗口的图经过输入框时是否高亮（dragover 只能看 types，读不到内容）。 */
export function isChatImageDragOver(
  types: readonly string[],
  activeDrag: ChatImageDragRecord | null,
  options: ComposerDropOptions,
): boolean {
  return options.acceptImageAttachments && isChatImageDrag(types, activeDrag);
}
