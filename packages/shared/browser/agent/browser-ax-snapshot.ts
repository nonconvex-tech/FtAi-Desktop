/**
 * 把 CDP `Accessibility.getFullAXTree` 的结果裁剪成模型可寻址的快照。
 *
 * 只保留能操作或有导航价值的节点：无 `backendDOMNodeId` 的节点定位不了，
 * 被标记 ignored 的节点对用户不可见，两类都不该出现在给模型的清单里。
 *
 * 清单带层级缩进与控件状态（disabled / checked / expanded / value / url …）：
 * 扁平清单区分不了列表里十个同名「删除」，也看不出哪个输入框已经填过、
 * 哪个按钮当前不可点，模型只能靠截图猜，主流浏览器工具的快照都带这些。
 */

import {
  createRefTable,
  type BrowserRefEntry,
  type BrowserRefTable,
} from "./browser-ref-table.ts";

/** CDP AXNode 的子集，只取本模块用得到的字段，测试才不必构造整棵真树。 */
export interface BrowserAxNode {
  nodeId: string;
  /** 父节点的 nodeId；根节点没有。用来算缩进层级。 */
  parentId?: string;
  backendDOMNodeId?: number;
  role?: string;
  name?: string;
  /** 描述性文本：placeholder、aria-describedby、title 等。补充说明控件用途。 */
  description?: string;
  ignored?: boolean;
  /** 表单控件当前值：textbox 的文本、slider 的数值。 */
  value?: string;
  disabled?: boolean;
  checked?: BrowserAxTristate;
  pressed?: BrowserAxTristate;
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  required?: boolean;
  readonly?: boolean;
  /** 标题层级。 */
  level?: number;
  /** 链接目标。CDP 把它放在 AX 属性里，不必再逐节点查 DOM 属性。 */
  url?: string;
}

export type BrowserAxTristate = "true" | "false" | "mixed";

/** 子 frame 的无障碍树，与主 frame 分开传入：nodeId 只在各自的树里唯一。 */
export interface BrowserAxFrame {
  url: string;
  nodes: readonly BrowserAxNode[];
}

/**
 * 把 `Accessibility.getFullAXTree` 的原始节点摊平成上面的简化结构。
 *
 * CDP 的 role / name / value 是 `{ type, value }` 包装而非裸字符串，状态则藏在
 * `properties: [{ name, value: { type, value } }]` 数组里，且都可能缺失；
 * 这层转换放在纯逻辑侧才测得到——真实 CDP 响应只有跑起 Electron 才拿得到。
 */
function axStringValue(field: unknown): string | undefined {
  if (field === null || typeof field !== "object") return undefined;
  const value = (field as { value?: unknown }).value;
  return typeof value === "string" ? value : undefined;
}

/** 控件值比 role/name 宽松一档：slider / spinbutton 的值是数字，转成字符串给模型看即可。 */
function axControlValue(field: unknown): string | undefined {
  const text = axStringValue(field);
  if (text !== undefined) return text;
  const value = field !== null && typeof field === "object"
    ? (field as { value?: unknown }).value
    : undefined;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

function axBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function axTristate(value: unknown): BrowserAxTristate | undefined {
  // Chromium 对 checked / pressed 给的是字符串三态；个别版本给布尔，一并收下
  if (value === true) return "true";
  if (value === false) return "false";
  return value === "true" || value === "false" || value === "mixed" ? value : undefined;
}

function axProperties(raw: unknown): Partial<BrowserAxNode> {
  if (!Array.isArray(raw)) return {};
  const out: Partial<BrowserAxNode> = {};
  for (const property of raw) {
    if (property === null || typeof property !== "object") continue;
    const { name, value } = property as { name?: unknown; value?: unknown };
    const inner = value !== null && typeof value === "object"
      ? (value as { value?: unknown }).value
      : undefined;
    switch (name) {
      case "disabled": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.disabled = parsed;
        break;
      }
      case "expanded": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.expanded = parsed;
        break;
      }
      case "selected": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.selected = parsed;
        break;
      }
      case "focused": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.focused = parsed;
        break;
      }
      case "required": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.required = parsed;
        break;
      }
      case "readonly": {
        const parsed = axBoolean(inner);
        if (parsed !== undefined) out.readonly = parsed;
        break;
      }
      case "checked": {
        const parsed = axTristate(inner);
        if (parsed !== undefined) out.checked = parsed;
        break;
      }
      case "pressed": {
        const parsed = axTristate(inner);
        if (parsed !== undefined) out.pressed = parsed;
        break;
      }
      case "level": {
        if (typeof inner === "number" && Number.isSafeInteger(inner) && inner > 0) {
          out.level = inner;
        }
        break;
      }
      case "url": {
        if (typeof inner === "string" && inner) out.url = inner;
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export function normalizeCdpAxNodes(nodes: unknown): BrowserAxNode[] {
  if (!Array.isArray(nodes)) return [];
  const normalized: BrowserAxNode[] = [];
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue;
    const raw = node as Record<string, unknown>;
    // nodeId 是这棵树里的标识，缺了就没法把结果对应回 CDP 侧
    if (typeof raw.nodeId !== "string") continue;
    const backendDOMNodeId = raw.backendDOMNodeId;
    const value = axControlValue(raw.value);
    const description = axStringValue(raw.description);
    normalized.push({
      nodeId: raw.nodeId,
      ...(typeof raw.parentId === "string" ? { parentId: raw.parentId } : {}),
      backendDOMNodeId: Number.isSafeInteger(backendDOMNodeId)
        ? (backendDOMNodeId as number)
        : undefined,
      role: axStringValue(raw.role),
      name: axStringValue(raw.name) ?? "",
      ...(description ? { description } : {}),
      ignored: raw.ignored === true,
      ...(value !== undefined ? { value } : {}),
      ...axProperties(raw.properties),
    });
  }
  return normalized;
}

export interface BrowserSnapshotResult {
  table: BrowserRefTable;
  /** 每行形如 `@e1 [button] "提交"`，按 DOM 层级缩进；无可交互节点时为空串。 */
  text: string;
}

/** 可被 Agent 操作的角色。 */
export const BROWSER_INTERACTIVE_ROLES = [
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
] as const;

/**
 * 不可操作但对定位页面结构有价值的角色。
 *
 * 弹层类角色必须在：模态框弹出时模型要能看出「这些按钮属于一个对话框」，
 * 否则会去点被遮住的页面元素，然后收到遮挡错误却不知道该关掉什么。
 */
export const BROWSER_LANDMARK_ROLES = ["heading", "dialog", "alertdialog", "alert"] as const;

const ADDRESSABLE_ROLES = new Set<string>([
  ...BROWSER_INTERACTIVE_ROLES,
  ...BROWSER_LANDMARK_ROLES,
]);

/** 名称与值都要截断：一段长文案或一个富文本框的全文不该占满整份快照。 */
const MAX_NAME_LENGTH = 120;
const MAX_VALUE_LENGTH = 80;
const MAX_URL_LENGTH = 160;

function isAddressable(node: BrowserAxNode): boolean {
  if (node.ignored === true) return false;
  // 没有 backendDOMNodeId 就取不到坐标，列出来只会让模型点一个必然失败的 ref
  if (typeof node.backendDOMNodeId !== "number") return false;
  return Boolean(node.role && ADDRESSABLE_ROLES.has(node.role));
}

function clip(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}

/** 状态后缀。只输出对操作有影响的状态，"未选中""未展开"这类默认态不占字。 */
function describeState(node: BrowserAxNode): string[] {
  const parts: string[] = [];
  if (node.level !== undefined) parts.push(`level=${node.level}`);
  if (node.disabled) parts.push("disabled");
  if (node.checked === "true") parts.push("checked");
  if (node.checked === "mixed") parts.push("checked=mixed");
  if (node.pressed === "true") parts.push("pressed");
  if (node.pressed === "mixed") parts.push("pressed=mixed");
  if (node.expanded === true) parts.push("expanded");
  if (node.expanded === false) parts.push("collapsed");
  if (node.selected) parts.push("selected");
  if (node.focused) parts.push("focused");
  if (node.required) parts.push("required");
  if (node.readonly) parts.push("readonly");
  if (node.value !== undefined && node.value !== "") {
    parts.push(`value=${JSON.stringify(clip(node.value, MAX_VALUE_LENGTH))}`);
  }
  if (node.url) parts.push(`url=${clip(node.url, MAX_URL_LENGTH)}`);
  return parts;
}

function renderLine(ref: string, node: BrowserAxNode, depth: number): string {
  const name = clip(node.name ?? "", MAX_NAME_LENGTH);
  const description = node.description ? clip(node.description, MAX_NAME_LENGTH) : "";

  // 标签构建：先是基础的 role 和 name，再补充 description（如果有且与 name 不同）
  let head = `@${ref} [${node.role}]`;
  if (name) head += ` "${name}"`;
  if (description && description !== name) {
    head += ` placeholder="${description}"`;
  }

  return `${"  ".repeat(depth)}${[head, ...describeState(node)].join(" ")}`;
}

/**
 * 一棵树里每个保留节点的缩进深度 = 它有多少个同样被保留的祖先。
 *
 * 按保留节点而不是原始 DOM 深度算：原始树里一个按钮动辄嵌在十几层 generic 容器里，
 * 按那个缩进整份快照都会顶到右边。
 */
function keptDepths(nodes: readonly BrowserAxNode[]): Map<string, number> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const kept = new Set(nodes.filter(isAddressable).map((node) => node.nodeId));
  const depths = new Map<string, number>();
  for (const node of nodes) {
    if (!kept.has(node.nodeId)) continue;
    let depth = 0;
    const seen = new Set<string>([node.nodeId]);
    let parentId = node.parentId;
    // seen 防环：CDP 不该给出环，但一份坏数据不该让快照死循环
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      if (kept.has(parentId)) depth += 1;
      parentId = byId.get(parentId)?.parentId;
    }
    depths.set(node.nodeId, depth);
  }
  return depths;
}

export function buildSnapshot(
  tabId: string,
  generation: number,
  nodes: readonly BrowserAxNode[],
  childFrames: readonly BrowserAxFrame[] = [],
): BrowserSnapshotResult {
  const entries: BrowserRefEntry[] = [];
  const lines: string[] = [];

  const appendTree = (tree: readonly BrowserAxNode[], baseDepth: number): number => {
    const depths = keptDepths(tree);
    let appended = 0;
    for (const node of tree) {
      const depth = depths.get(node.nodeId);
      if (depth === undefined || typeof node.backendDOMNodeId !== "number") continue;
      // 编号按已保留的节点递增，裁掉的不占号：模型看到的清单是连续的
      const ref = `e${entries.length + 1}`;
      entries.push({ ref, backendDOMNodeId: node.backendDOMNodeId, role: node.role ?? "", name: node.name ?? "" });
      lines.push(renderLine(ref, node, baseDepth + depth));
      appended += 1;
    }
    return appended;
  };

  appendTree(nodes, 0);
  for (const frame of childFrames) {
    // 空 frame 不占行：广告位、埋点 iframe 大多没有可操作元素，列出来只是噪音
    const headerIndex = lines.length;
    lines.push(`[iframe] "${clip(frame.url, MAX_URL_LENGTH)}"`);
    if (appendTree(frame.nodes, 1) === 0) lines.splice(headerIndex, 1);
  }

  return {
    table: createRefTable(tabId, generation, entries),
    text: lines.join("\n"),
  };
}
