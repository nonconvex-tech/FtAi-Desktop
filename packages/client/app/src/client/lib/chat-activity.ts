/**
 * 执行轨迹的步骤分组（行为与取值见 docs/features/chat-activity-groups.md）。
 *
 * 一轮回复里，两段正文之间连续的工具调用算一段；一段有两步及以上时折成一组，组头只显示摘要或正在执行的那一步，
 * 免得步骤一多就把正文淹没。这里只决定怎么分组、摘要怎么数，渲染在 Blocks.tsx。
 */

import type { ChatBlock, ChatItem } from "@/types";
import {
  browserActivityBrowser,
  browserActivityRunning,
  collapseBrowserToolBlocks,
  type BrowserActivityGroup,
  type BrowserToolCallItem,
  type ChatBlockOrBrowserActivity,
} from "@/lib/chat-browser-activity";
import { dataToolKind, handedOffPlan, isHandbackCall, isSubAgentToolCall, isWebFetchToolCall, taskItemStatus } from "@/lib/chat-task";
import { isSendFileItem } from "@/lib/send-file-display";
import { dedupeTrajectoryImages, toolTrajectoryImages, type TrajectoryImage } from "@/lib/tool-image";
import { BROWSER_AGENT_TOOL_NAMESPACE, type BrowserKind } from "@shared/browser/agent/browser-agent-contract";

/** 工具条目的种类：决定行首图标，也是组摘要的分类。 */
export type ToolActivityKind =
  | "edit" | "read" | "search" | "command" | "webSearch" | "webFetch" | "data"
  | "browser" | "mcp" | "agent" | "tool" | "todo" | "compaction";

/** 内置文件与搜索工具的种类。 */
const FILE_TOOL_KINDS: Readonly<Record<string, ToolActivityKind>> = {
  edit: "edit", write: "edit", read: "read", read_image: "read", grep: "search", glob: "search",
};

export function toolActivityKind(item: ChatItem): ToolActivityKind {
  switch (item.type) {
    case "commandExecution": return "command";
    case "webSearch": return "webSearch";
    case "todoList": return "todo";
    case "contextCompaction": return "compaction";
    case "mcpToolCall": return "mcp";
    case "dynamicToolCall": return item.namespace === BROWSER_AGENT_TOOL_NAMESPACE ? "browser" : "tool";
    case "toolCall":
      // 失败的联网搜索按通用卡片显示（见 chat-events），仍算网页搜索。
      if (item.tool === "web_search") return "webSearch";
      if (isSubAgentToolCall(item)) return "agent";
      if (isWebFetchToolCall(item)) return "webFetch";
      if (dataToolKind(item)) return "data";
      // MCP 工具在宿主里注册成 `mcp__<服务器>__<工具>`。
      if (item.tool.startsWith("mcp__")) return "mcp";
      return FILE_TOOL_KINDS[item.tool] ?? "tool";
  }
}

/** 文件工具的目标路径：宿主的 read、edit、write 用 `file_path`，0.12 写下的会话用 `path`。没有时为 undefined。 */
export function toolFilePath(item: ChatItem): string | undefined {
  if (item.type !== "toolCall" || !item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) return undefined;
  const { file_path: filePath, path } = item.arguments as Record<string, unknown>;
  const value = typeof filePath === "string" && filePath ? filePath : path;
  return typeof value === "string" && value ? value : undefined;
}

/**
 * 组里的一项：一步工具调用、合并后的浏览器活动（算一步），或夹在步骤之间的思考与子 agent 的回报、结束（不算步骤：
 * 不计入成组门槛与摘要，只在展开后出现）。
 */
export type ActivityEntry = Extract<ChatBlock, { type: "tool" | "reasoning" | "subagentNote" }> | BrowserActivityGroup;
/** 组里的一步。 */
export type ActivityStep = Exclude<ActivityEntry, { type: "reasoning" | "subagentNote" }>;

export interface ActivityGroup {
  type: "activityGroup";
  /** 取第一步的 key：流式追加后续步骤时组件不重建。 */
  key: string;
  entries: ActivityEntry[];
}

export type ChatActivityBlock = ChatBlockOrBrowserActivity | ActivityGroup;

/** 成组门槛：一段里至少这么多步才折起来，只有一步时折叠只会多点一下。 */
const MIN_GROUP_STEPS = 2;

/** 发送的文件、MCP App 与上下文压缩是要直接看到的内容，Orchestrator 的交接是换模型的分界，都单独成行，并把前后隔成两段；浏览器截图属过程观察，随相邻步骤一起折进活动组。 */
function groupableTool(item: ChatItem): boolean {
  return !isSendFileItem(item) && item.type !== "mcpToolCall" && item.type !== "contextCompaction" && handedOffPlan(item) === undefined && !isHandbackCall(item);
}

function isStep(entry: ActivityEntry): entry is ActivityStep {
  return entry.type !== "reasoning" && entry.type !== "subagentNote";
}

function stepKey(step: ActivityStep): string {
  return step.type === "browserActivity" ? step.key : step.item.id;
}

/**
 * 把一串对话块分组：先把相邻的无标题浏览器调用合成一步，再把连续的步骤（中间可以夹着思考）收成一组。
 * 正文、错误、提问结果与单独成行的工具原样保留，并打断分组；不够成组的一段原样展开。
 */
export function groupActivityBlocks(blocks: readonly ChatBlock[]): ChatActivityBlock[] {
  const out: ChatActivityBlock[] = [];
  let run: ActivityEntry[] = [];
  const flush = () => {
    const steps = run.filter(isStep);
    if (steps.length >= MIN_GROUP_STEPS) out.push({ type: "activityGroup", key: `activity:${stepKey(steps[0]!)}`, entries: run });
    else out.push(...run);
    run = [];
  };
  for (const block of collapseBrowserToolBlocks(blocks)) {
    if (block.type === "reasoning" || block.type === "subagentNote" || block.type === "browserActivity" || (block.type === "tool" && groupableTool(block.item))) {
      run.push(block);
      continue;
    }
    flush();
    out.push(block);
  }
  flush();
  return out;
}

/** 摘要里的类别，按出现的先后固定排序；MCP 并进「其他工具」。 */
const SUMMARY_ORDER = ["edit", "read", "search", "command", "webSearch", "webFetch", "data", "browser", "agent", "tool", "todo"] as const;
type SummaryKind = (typeof SUMMARY_ORDER)[number];

export type ActivitySummaryPart =
  | { kind: Exclude<SummaryKind, "browser">; count: number }
  | { kind: "browser"; browser: BrowserKind | "mixed" };

/**
 * 组头摘要：只列这一组里出现过的类别。编辑、读取按不同的文件数（同一个文件读几次只算一个），没有路径的按调用算；
 * 浏览器不计数，只说用的是哪个浏览器；子 agent 只数启动成了的委派，没启动成的算一次工具调用；其余按调用次数。
 */
export function activitySummary(entries: readonly ActivityEntry[]): ActivitySummaryPart[] {
  const counts = new Map<SummaryKind, number>();
  const files = { edit: new Set<string>(), read: new Set<string>() };
  const browserItems: BrowserToolCallItem[] = [];
  for (const entry of entries) {
    if (entry.type === "reasoning" || entry.type === "subagentNote") continue;
    if (entry.type === "browserActivity") {
      browserItems.push(...entry.items);
      continue;
    }
    const kind = toolActivityKind(entry.item);
    if (kind === "agent" && taskItemStatus(entry.item) === "failed") {
      counts.set("tool", (counts.get("tool") ?? 0) + 1);
      continue;
    }
    if (kind === "browser") browserItems.push(entry.item as BrowserToolCallItem);
    else if (kind === "edit" || kind === "read") files[kind].add(toolFilePath(entry.item) ?? `call:${entry.item.id}`);
    else if (kind !== "compaction") {
      const key = kind === "mcp" ? "tool" : kind;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  counts.set("edit", files.edit.size);
  counts.set("read", files.read.size);
  return SUMMARY_ORDER.flatMap((kind): ActivitySummaryPart[] => {
    if (kind === "browser") {
      return browserItems.length ? [{ kind, browser: browserActivityBrowser({ type: "browserActivity", key: "", items: browserItems }) }] : [];
    }
    const count = counts.get(kind) ?? 0;
    return count > 0 ? [{ kind, count }] : [];
  });
}

function stepRunning(step: ActivityStep): boolean {
  return step.type === "browserActivity" ? browserActivityRunning(step) : taskItemStatus(step.item) === "inProgress";
}

/** 生成中组头显示的那一步：最后一个还在执行的；两步之间没有在跑的，就取最近的一步，组头不来回跳。 */
export function currentActivityStep(entries: readonly ActivityEntry[]): ActivityStep | undefined {
  const steps = entries.filter(isStep);
  return [...steps].reverse().find(stepRunning) ?? steps[steps.length - 1];
}

/** 汇总活动组内各步骤产生的图片与截图缩略图（按图片源保序去重）。 */
export function activityEntriesImages(entries: readonly ActivityEntry[], cwd?: string): TrajectoryImage[] {
  return dedupeTrajectoryImages(entries.flatMap((entry) => {
    if (entry.type === "reasoning" || entry.type === "subagentNote") return [];
    if (entry.type === "browserActivity") return entry.items.flatMap((item) => toolTrajectoryImages(item, cwd));
    return toolTrajectoryImages(entry.item, cwd);
  }));
}
