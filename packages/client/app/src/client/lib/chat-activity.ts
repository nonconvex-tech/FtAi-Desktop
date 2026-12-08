/**
 * 执行轨迹的步骤分组。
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
  | "browser" | "computer" | "mcp" | "agent" | "tool" | "todo" | "compaction";

/** 内置文件与搜索工具的种类。 */
const FILE_TOOL_KINDS: Readonly<Record<string, ToolActivityKind>> = {
  edit: "edit", write: "edit", read: "read", read_image: "read", grep: "search", glob: "search",
};

/** 电脑操控工具（`computer_*`）：桌面操作类步骤，在非调试模式下与浏览器活动一样折叠合并。 */
export function isComputerUseTool(item: ChatItem): boolean {
  return item.type === "toolCall" && item.tool.startsWith("computer_");
}

/** 内部元工具检索（`tool_search`）：普通模式下隐去，仅在调试模式或失败时展示。 */
export function isInternalDebugTool(item: ChatItem): boolean {
  return item.type === "toolCall" && item.tool === "tool_search" && taskItemStatus(item) !== "failed";
}

/** 电脑操控产生的临时截图目录（`ftai-cu-screenshots` / `ftai-cu-dev-screenshots`）读取：普通模式下并入电脑操控缩略图，不单独计为读文件。 */
export function isComputerUseTempScreenshotRead(item: ChatItem): boolean {
  if (item.type !== "toolCall" || (item.tool !== "read" && item.tool !== "read_image")) return false;
  if (taskItemStatus(item) === "failed") return false;
  const path = toolFilePath(item);
  return !!path && /(?:^|[\\/])ftai-cu(?:-dev)?-screenshots[\\/]/iu.test(path);
}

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
      if (isComputerUseTool(item)) return "computer";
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

/** 连续电脑操控步骤折叠成的单行活动组（与浏览器活动组对称）；普通模式下会吸收夹在中间的临时截图读取并保留缩略图。 */
export interface ComputerActivityGroup {
  type: "computerActivity";
  /** 分组 key 取首条电脑操控调用 id：流式追加后续步骤时组件不重建。 */
  key: string;
  /** 实际执行的电脑操控步骤（不含临时截图读取与 tool_search）。 */
  items: ChatItem[];
  /** 关联的全部原始调用（含夹在中间的临时截图读取，供汇总右侧缩略图）。 */
  allItems: ChatItem[];
}

export function computerActivityRunning(group: ComputerActivityGroup): boolean {
  return group.items.some((item) => taskItemStatus(item) === "inProgress");
}

/**
 * 组里的一项：一步工具调用、合并后的浏览器/电脑操控活动（算一步），或夹在步骤之间的思考与子 agent 的回报、结束（不算步骤：
 * 不计入成组门槛与摘要，只在展开后出现）。
 */
export type ActivityEntry =
  | Extract<ChatBlock, { type: "tool" | "reasoning" | "subagentNote" }>
  | BrowserActivityGroup
  | ComputerActivityGroup;
/** 组里的一步。 */
export type ActivityStep = Exclude<ActivityEntry, { type: "reasoning" | "subagentNote" }>;

export interface ActivityGroup {
  type: "activityGroup";
  /** 取第一步的 key：流式追加后续步骤时组件不重建。 */
  key: string;
  entries: ActivityEntry[];
}

export type ChatActivityBlock = ChatBlockOrBrowserActivity | ComputerActivityGroup | ActivityGroup;

export interface GroupActivityOptions {
  /** 调试模式：为 true 时不隐藏 tool_search / 电脑操控临时截图，也不折叠电脑操控子组，展示完整原始轨迹。 */
  debugMode?: boolean;
}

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
  return step.type === "browserActivity" || step.type === "computerActivity" ? step.key : step.item.id;
}

/**
 * 普通模式下预处理步骤块：
 * 1. 隐藏未失败的 `tool_search` 元调用；
 * 2. 把连续的 `computer_*` 电脑操控调用及其穿插的临时截图读取（`ftai-cu[-dev]-screenshots`）合并为 `computerActivity`，
 *    既消除了反复刷屏的临时路径与微操行，又完整保留截图缩略图。
 */
function collapseComputerBlocks(
  blocks: readonly ChatBlockOrBrowserActivity[],
): Array<ChatBlockOrBrowserActivity | ComputerActivityGroup> {
  const out: Array<ChatBlockOrBrowserActivity | ComputerActivityGroup> = [];
  let pendingTempShots: ChatItem[] = [];

  for (const block of blocks) {
    if (block.type === "tool" && isInternalDebugTool(block.item)) {
      continue;
    }
    if (block.type === "tool" && isComputerUseTempScreenshotRead(block.item)) {
      const last = out[out.length - 1];
      if (last?.type === "computerActivity") {
        last.allItems.push(block.item);
      } else if (last?.type === "tool" && isComputerUseTool(last.item)) {
        out[out.length - 1] = {
          type: "computerActivity",
          key: last.item.id,
          items: [last.item],
          allItems: [last.item, block.item],
        };
      } else {
        pendingTempShots.push(block.item);
      }
      continue;
    }
    if (block.type === "tool" && isComputerUseTool(block.item)) {
      const last = out[out.length - 1];
      if (last?.type === "computerActivity") {
        last.items.push(block.item);
        last.allItems.push(...pendingTempShots, block.item);
        pendingTempShots = [];
        continue;
      }
      if (last?.type === "tool" && isComputerUseTool(last.item)) {
        out[out.length - 1] = {
          type: "computerActivity",
          key: last.item.id,
          items: [last.item, block.item],
          allItems: [last.item, ...pendingTempShots, block.item],
        };
        pendingTempShots = [];
        continue;
      }
      if (pendingTempShots.length > 0) {
        out.push({
          type: "computerActivity",
          key: block.item.id,
          items: [block.item],
          allItems: [...pendingTempShots, block.item],
        });
        pendingTempShots = [];
        continue;
      }
      out.push(block);
      continue;
    }
    // 遇到非电脑操控块时清空未挂载的孤立临时截图（不作为“读取文件”刷屏）
    pendingTempShots = [];
    out.push(block);
  }
  return out;
}

/**
 * 把一串对话块分组：先把相邻的无标题浏览器调用合成一步（普通模式下同时折叠电脑操控与内部元调用），再把连续的步骤（中间可以夹着思考）收成一组。
 * 正文、错误、提问结果与单独成行的工具原样保留，并打断分组；不够成组的一段原样展开。
 */
export function groupActivityBlocks(
  blocks: readonly ChatBlock[],
  options?: GroupActivityOptions,
): ChatActivityBlock[] {
  const debugMode = options?.debugMode === true;
  const collapsedBrowser = collapseBrowserToolBlocks(blocks);
  const preprocessed: Array<ChatBlockOrBrowserActivity | ComputerActivityGroup> = debugMode
    ? collapsedBrowser
    : collapseComputerBlocks(collapsedBrowser);

  const out: ChatActivityBlock[] = [];
  let run: ActivityEntry[] = [];
  const flush = () => {
    const steps = run.filter(isStep);
    if (steps.length >= MIN_GROUP_STEPS) out.push({ type: "activityGroup", key: `activity:${stepKey(steps[0]!)}`, entries: run });
    else out.push(...run);
    run = [];
  };
  for (const block of preprocessed) {
    if (
      block.type === "reasoning"
      || block.type === "subagentNote"
      || block.type === "browserActivity"
      || block.type === "computerActivity"
      || (block.type === "tool" && groupableTool(block.item))
    ) {
      run.push(block);
      continue;
    }
    flush();
    out.push(block);
  }
  flush();
  return out;
}

/** 展开列表中的连续同类工具合并项（仅非调试模式使用，把连续多次 hover / read 等收成一行）。 */
export interface MergedToolRun {
  type: "mergedTools";
  key: string;
  tool: string;
  kind: ToolActivityKind;
  items: ChatItem[];
}

export type DisplayActivityRow = ActivityEntry | MergedToolRun;

function mergeableToolKey(item: ChatItem): string | null {
  if (item.type !== "toolCall") return null;
  if (taskItemStatus(item) !== "completed") return null;
  if (isSubAgentToolCall(item)) return null;
  return item.tool;
}

/** 把连续两次及以上已完成的同类 `toolCall`（如连续多次 `computer_hover`）折成一条可展开的合并行。 */
export function mergeConsecutiveToolItems(items: readonly ChatItem[]): Array<ChatItem | MergedToolRun> {
  const out: Array<ChatItem | MergedToolRun> = [];
  let runKey: string | null = null;
  let run: ChatItem[] = [];

  const flush = () => {
    if (run.length >= 2 && runKey) {
      out.push({ type: "mergedTools", key: `merged:${run[0]!.id}`, tool: runKey, kind: toolActivityKind(run[0]!), items: run });
    } else {
      out.push(...run);
    }
    runKey = null;
    run = [];
  };

  for (const item of items) {
    const key = mergeableToolKey(item);
    if (key && key === runKey) {
      run.push(item);
      continue;
    }
    flush();
    if (key) {
      runKey = key;
      run = [item];
    } else {
      out.push(item);
    }
  }
  flush();
  return out;
}

/** 把活动组展开列表里连续两次及以上的同类已完成 `toolCall` 合并为一条可展开行。 */
export function mergeConsecutiveActivityEntries(entries: readonly ActivityEntry[]): DisplayActivityRow[] {
  const out: DisplayActivityRow[] = [];
  let runKey: string | null = null;
  let run: Extract<ActivityEntry, { type: "tool" }>[] = [];

  const flush = () => {
    if (run.length >= 2 && runKey) {
      const items = run.map((entry) => entry.item);
      out.push({ type: "mergedTools", key: `merged:${items[0]!.id}`, tool: runKey, kind: toolActivityKind(items[0]!), items });
    } else {
      out.push(...run);
    }
    runKey = null;
    run = [];
  };

  for (const entry of entries) {
    const key = entry.type === "tool" ? mergeableToolKey(entry.item) : null;
    if (key && key === runKey && entry.type === "tool") {
      run.push(entry);
      continue;
    }
    flush();
    if (key && entry.type === "tool") {
      runKey = key;
      run = [entry];
    } else {
      out.push(entry);
    }
  }
  flush();
  return out;
}

/** 摘要里的类别，按出现的先后固定排序；MCP 并进「其他工具」。 */
const SUMMARY_ORDER = ["edit", "read", "search", "command", "webSearch", "webFetch", "data", "browser", "computer", "agent", "tool", "todo"] as const;
type SummaryKind = (typeof SUMMARY_ORDER)[number];

export type ActivitySummaryPart =
  | { kind: Exclude<SummaryKind, "browser" | "computer">; count: number }
  | { kind: "browser"; browser: BrowserKind | "mixed" }
  | { kind: "computer"; count: number };

/**
 * 组头摘要：只列这一组里出现过的类别。编辑、读取按不同的文件数（同一个文件读几次只算一个），没有路径的按调用算；
 * 浏览器与电脑操控按独立类别汇总；子 agent 只数启动成了的委派，没启动成的算一次工具调用；其余按调用次数。
 */
export function activitySummary(entries: readonly ActivityEntry[]): ActivitySummaryPart[] {
  const counts = new Map<SummaryKind, number>();
  const files = { edit: new Set<string>(), read: new Set<string>() };
  const browserItems: BrowserToolCallItem[] = [];
  let computerCount = 0;
  for (const entry of entries) {
    if (entry.type === "reasoning" || entry.type === "subagentNote") continue;
    if (entry.type === "browserActivity") {
      browserItems.push(...entry.items);
      continue;
    }
    if (entry.type === "computerActivity") {
      computerCount += entry.items.length;
      continue;
    }
    const kind = toolActivityKind(entry.item);
    if (kind === "agent" && taskItemStatus(entry.item) === "failed") {
      counts.set("tool", (counts.get("tool") ?? 0) + 1);
      continue;
    }
    if (kind === "browser") browserItems.push(entry.item as BrowserToolCallItem);
    else if (kind === "computer") computerCount += 1;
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
    if (kind === "computer") {
      return computerCount > 0 ? [{ kind, count: computerCount }] : [];
    }
    const count = counts.get(kind) ?? 0;
    return count > 0 ? [{ kind, count }] : [];
  });
}

function stepRunning(step: ActivityStep): boolean {
  if (step.type === "browserActivity") return browserActivityRunning(step);
  if (step.type === "computerActivity") return computerActivityRunning(step);
  return taskItemStatus(step.item) === "inProgress";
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
    if (entry.type === "computerActivity") return entry.allItems.flatMap((item) => toolTrajectoryImages(item, cwd));
    return toolTrajectoryImages(entry.item, cwd);
  }));
}
