/** 选中片段的归属信息，由消息 DOM 上的稳定 data-* 标记提供。 */
export interface QuoteSelectionSource {
  messageId: string;
  role: "user" | "assistant";
  /** 单条消息内的连续 Markdown 正文身份；工具卡分隔后的正文必须使用不同 id。 */
  segmentId: string;
}

const MESSAGE_ID_ATTR = "data-quote-message-id";
const MESSAGE_ROLE_ATTR = "data-quote-message-role";
const MESSAGE_SEGMENT_ATTR = "data-quote-segment-id";

export interface QuoteSelectionRoot {
  element: Element;
  source: QuoteSelectionSource;
}

function findSelectionRoot(node: Node | null): QuoteSelectionRoot | null {
  let element: Element | null = node?.nodeType === 1
    ? node as Element
    : (node?.parentElement ?? null);
  while (element) {
    const messageId = element.getAttribute(MESSAGE_ID_ATTR);
    if (messageId) {
      const role = element.getAttribute(MESSAGE_ROLE_ATTR);
      const segmentId = element.getAttribute(MESSAGE_SEGMENT_ATTR);
      if ((role !== "user" && role !== "assistant") || !segmentId) return null;
      return {
        element,
        source: { messageId, role, segmentId },
      };
    }
    element = element.parentElement;
  }
  return null;
}

function boundaryNode(node: Node, offset: number, edge: "start" | "end"): Node {
  if (findSelectionRoot(node)) return node;
  const children = node.childNodes;
  if (!children.length) return node;

  // WebKit 常把端点放在父容器 child boundary：start 指向 offset 后的 child，
  // end 指向 offset 前的 child。这样“结束在下一条消息起点”的选区仍归前一条消息。
  if (edge === "start") return children[offset] ?? children[Math.max(0, offset - 1)] ?? node;
  return children[Math.max(0, offset - 1)] ?? children[offset] ?? node;
}

/**
 * 解析 Range 两端归属；两端必须落在同一个连续正文节点。
 *
 * 不能只比较 messageId：一条助手消息可能有多段正文，中间夹着工具状态。正文节点不同就拒绝，
 * 同时也自然排除时间、操作按钮和「已处理」等没有引用标记的消息 UI。
 */
export function resolveQuoteRange(
  range: Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset">,
): QuoteSelectionRoot | null {
  const start = findSelectionRoot(boundaryNode(
    range.startContainer,
    range.startOffset,
    "start",
  ));
  const end = findSelectionRoot(boundaryNode(
    range.endContainer,
    range.endOffset,
    "end",
  ));
  if (!start || !end) return null;
  return start.element === end.element ? start : null;
}

export function resolveQuoteRangeSource(
  range: Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset">,
): QuoteSelectionSource | null {
  return resolveQuoteRange(range)?.source ?? null;
}

export interface QuoteRangeTextSelection {
  segmentId: string;
  start: number;
  end: number;
}

/**
 * 把连续正文偏移还原为逐 Text 节点 Range，供 CSS Custom Highlight 精确绘制。
 *
 * 跨块原生 Selection 会把段落余白和表格单元格一起铺色；拆成独立 Range 后只保留实际文字片段，
 * 同时不包裹或改写 Markdown DOM，避免与 React 对 dangerouslySetInnerHTML 正文的更新竞争节点。
 */
export function quoteTextFragmentRanges(
  root: Element,
  selection: QuoteRangeTextSelection,
): Range[] {
  const showText = root.ownerDocument.defaultView?.NodeFilter.SHOW_TEXT ?? 4;
  const walker = root.ownerDocument.createTreeWalker(root, showText);
  const ranges: Range[] = [];
  let cursor = 0;
  let current = walker.nextNode();

  while (current) {
    const node = current as Text;
    const nodeEnd = cursor + node.data.length;
    const sliceStart = Math.max(selection.start, cursor);
    const sliceEnd = Math.min(selection.end, nodeEnd);
    if (sliceEnd > sliceStart) {
      const localStart = sliceStart - cursor;
      const localEnd = sliceEnd - cursor;
      // 与 annotation 投影一致：块间纯换行不着色，也不能制造整块空白高亮。
      if (node.data.slice(localStart, localEnd).trim()) {
        const range = root.ownerDocument.createRange();
        range.setStart(node, localStart);
        range.setEnd(node, localEnd);
        ranges.push(range);
      }
    }
    cursor = nodeEnd;
    current = walker.nextNode();
  }

  return ranges;
}

function boundaryTextOffset(
  range: Range,
  root: Element,
  edge: "start" | "end",
): number | null {
  const container = edge === "start" ? range.startContainer : range.endContainer;
  const offset = edge === "start" ? range.startOffset : range.endOffset;
  // WebKit 把端点放在正文父容器的 child boundary 时，归属解析已经确认相邻 child 是本正文。
  // 此时使用正文首/尾作为规范化端点，不能拿父容器偏移直接构造越界 Range。
  if (container !== root && !root.contains(container)) {
    return edge === "start" ? 0 : (root.textContent?.length ?? 0);
  }

  try {
    const measure = root.ownerDocument.createRange();
    measure.setStart(root, 0);
    measure.setEnd(container, offset);
    return measure.toString().length;
  } catch {
    return null;
  }
}

/** 捕获相对连续正文根节点的精确文本偏移；之后重建高亮不再依赖原生 Selection。 */
export function quoteRangeTextSelection(
  range: Range,
  resolved: QuoteSelectionRoot,
): QuoteRangeTextSelection | null {
  const start = boundaryTextOffset(range, resolved.element, "start");
  const end = boundaryTextOffset(range, resolved.element, "end");
  if (start === null || end === null || end <= start) return null;
  return { segmentId: resolved.source.segmentId, start, end };
}

export const quoteSelectionAttrs = {
  idAttr: MESSAGE_ID_ATTR,
  roleAttr: MESSAGE_ROLE_ATTR,
  segmentAttr: MESSAGE_SEGMENT_ATTR,
};
