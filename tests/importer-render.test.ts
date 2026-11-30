/**
 * 导入的会话在新界面里显示的内容与旧界面一致。
 *
 * 旧的一侧是导入器第 1 项按旧界面规则还原的 `Message[]`；新的一侧把导入器写出的会话日志交给新界面自己的
 * 还原代码（`messagesFromSessionEvents`）。两侧都规范成同一种序列再比较：用户消息（正文、文件附件、Skill）、
 * 正文、推理、工具卡片、子 agent 入口、行情卡片快照与回复的结局。
 *
 * 两侧都读 Rust 导入器样本 fixture 里的期望值，不跑导入器：旧消息是 `expected/messages/`（顶层会话）与
 * `expected/child-messages/`（子 agent），日志与改动副本是 `expected/session-logs/`，`expected/render.json` 列出每个会话
 * 对应的旧消息与子 agent 入口。这些由 0.12 的 TS 导入器在删除前生成（提交 87ca6248 的 `make-session-logs.ts`）；Rust 导入器
 * 写出的日志与它逐行相同（Rust 导入器的 `tests/import_sessions.rs`），还原的旧消息与它相同（`tests/samples.rs`），所以这里守的
 * 就是 Rust 导入的会话在新界面里的显示。
 *
 * 旧的一侧按导入器的工具对照写出「新界面应当显示成什么」：命令、`read` 等照旧显示，MCP 与文件改动按
 * 新版的工具名显示成通用工具卡片，带界面的 MCP 显示成 MCP App，委派子 agent 显示成入口。已知且有意的不同，比较前在旧的一侧补上：
 * - 没有回复的用户消息，新版跟一条已中断的空回复；
 * - 工具结果按新版的工具自己会写的样子：命令非零退出显示失败、输出末尾标出退出码，没有输出的是 `(no output)`；
 *   失败的原因前加 `Error: `（浏览器工具除外）；
 * - 没有结束的工具调用，新版显示为失败（结果是 0.12 的收尾文案，不比较）；
 * - 新界面没有对应显示的旧内容（审批、问答、计划、系统提示条等）只留作记录，不显示；
 * - 用户的文件附件从旧版发送前暂存的副本读，副本已经不在的不导入（同样只留作记录），新版不显示这个文件。
 *
 * 子 agent 的子会话同样比较：旧的一侧是子 thread 照旧界面打开子 agent 时的读法回放出的消息。
 *
 * 每轮改动卡另核对两侧内容：导入器存下的改前、改后要能由旧 diff 正向应用对上。修改的文件
 * 还原不出（没有快照或快照对不上）时新界面显示对比不可用，这是已知的不同，单独计数；新增与删除必须都对上。
 * 旧 diff 本身不合规（块头的行数与块里的行对不上，只见于手工造的测试会话）的无从核对，同样单独计数。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import type { Message } from "@/types";
import { displayExternalFilePath, displayFilePath, isFilePathOutsideRoots } from "@/lib/path-display";
import { messagesFromSessionEvents } from "@/services/rust/chat-history";
import type { SessionEvent } from "@/services/rust/session-events";
import { BROWSER_AGENT_PAGE_TOOLS, BROWSER_AGENT_TAB_TOOLS, BROWSER_CHROME_ONLY_TOOLS } from "@shared/browser/agent/browser-agent-contract";

const FIXTURES = join(import.meta.dirname, "../apps/rust-host/plugins/importer/tests/fixtures/samples");

/** 旧界面的消息里这里读到的部分（旧版 `Message`，形状见 fixture）。 */
type LegacyItem = { type: string; status?: string } & Record<string, unknown>;
interface LegacyChangedFile { path: string; kind: string; added: number; removed: number; oldPath?: string | null; tooLarge?: boolean; diff?: string }
interface LegacyMessage {
  id: string;
  clientUserMessageId?: string;
  role: string;
  content: string;
  status?: string;
  errorText?: string;
  interruption?: { source: string };
  attachments?: { kind: string; id: string; name: string }[];
  skills?: { name: string }[];
  reasoning?: string;
  blocks?: ({ type: "text" | "reasoning"; text: string } | { type: "tool"; item: LegacyItem })[];
  stockCardSnapshots?: unknown[];
  turnChanges?: { cwd?: string; files?: LegacyChangedFile[] };
}

/** 子 agent 入口：thread id（小写）→ 入口上的名字。 */
type Children = ReadonlyMap<string, string>;

/** 旧版发送前把第 `index` 个文件附件暂存在 `desktop/attachments/<发送时的消息 id>/<index>/` 下，导入器只从这份副本读。 */
type Staged = (message: LegacyMessage, index: number) => boolean;

function stagedIn(ftaiHome: string): Staged {
  return (message, index) => [message.clientUserMessageId, message.id].some((dir) => {
    const path = dir === undefined ? undefined : join(ftaiHome, "desktop/attachments", dir, String(index));
    return path !== undefined && existsSync(path) && readdirSync(path).length === 1;
  });
}

/** MCP 工具在新版的名字（同 Rust 宿主 mcp 插件的 `tools.rs`）：原样合规时是 `mcp__<服务器>__<工具>`，否则替换字符、截断并附上摘要。 */
function mcpToolName(server: string, tool: string): string {
  const joined = `mcp__${server}__${tool}`;
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, "_");
  if (normalized === joined && normalized.length <= 64) return normalized;
  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 12);
  return `${normalized.slice(0, 64 - 12 - 1)}_${hash}`;
}

const BROWSER_TOOLS = new Set<string>([...Object.keys(BROWSER_AGENT_PAGE_TOOLS), ...BROWSER_AGENT_TAB_TOOLS, ...BROWSER_CHROME_ONLY_TOOLS]);

/** 规范序列的一项：种类与要比较的字段。旧的一侧只给出要比较的字段，新的一侧多出的字段不管。 */
type Item = { kind: string } & Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function sequenceBuilder() {
  const items: Item[] = [];
  return {
    items,
    push(item: Item): void {
      const last = items.at(-1);
      // 相邻的正文（推理）合成一段：新旧两边切块的位置不同，显示时是连着的
      if ((item.kind === "text" || item.kind === "reasoning") && last?.kind === item.kind) last.text = String(last.text) + String(item.text);
      else items.push(item);
    },
  };
}

/** 旧版的结局：完成、出错（连同显示的错误文案）、用户停止、其他中断（旧版的后端中断、应用重启在新版里同显示为已中断）。 */
function endingOf(message: { status?: string; errorText?: string; interruption?: { source: string } }): string {
  if (message.status === "error") return `error ${message.errorText ?? ""}`;
  if (message.status === "stopped") return message.interruption?.source === "user" ? "stopped user" : "stopped other";
  return "done";
}

// ---- 旧的一侧：新界面应当显示成什么 ----

/** 新版的工具把抛出的错误写成 `Error: <原因>`。 */
function errorText(reason: string | undefined): string {
  return reason ? `Error: ${reason}` : "";
}

/** 跑完了的命令在新版的结果：输出（没有时为 `(no output)`），非零退出另起一行标出退出码（同 0.12 的 `tool-bash`）。 */
function commandOutput(output: string, exitCode: unknown): string {
  const body = output === "" ? "(no output)" : output;
  if (typeof exitCode !== "number" || exitCode === 0) return body;
  return `${body.endsWith("\n") ? body : `${body}\n`}[exit code: ${String(exitCode)}]`;
}

function oldStatus(item: LegacyItem): "completed" | "failed" {
  // 有退出码的命令跑完了：新版非零退出不算失败
  if (item.type === "commandExecution" && typeof item.exitCode === "number" && item.status !== "inProgress" && item.status !== "declined") return "completed";
  if (item.status !== "completed") return "failed";
  if (item.type === "dynamicToolCall" && item.success === false) return "failed";
  if (item.type === "mcpToolCall" && isRecord(item.result) && item.result.isError === true) return "failed";
  return "completed";
}

/** 结果正文：完成的看输出，失败的看出错原因；没有结束的调用不比较（新版是 0.12 的收尾文案）。 */
function resultFields(item: LegacyItem, output: string | undefined, error: string | undefined): Record<string, unknown> {
  if (item.status === "inProgress" || item.status === "declined") return {};
  return oldStatus(item) === "completed" ? { output: output ?? "" } : { error: errorText(error ?? output) };
}

function oldCard(item: LegacyItem, children: Children, stopped = false): Item | undefined {
  const status = oldStatus(item);
  const args = item.arguments;
  switch (item.type) {
    case "commandExecution": {
      const output = str(item.aggregatedOutput) ?? str(item.output) ?? "";
      // 旧 Rust 展示串的 shell 包装不再送给模型；独立比对旧解析器留下的唯一脚本正文。
      const commands = new Set((Array.isArray(item.commandActions) ? item.commandActions : []).flatMap(action => isRecord(action) && typeof action.command === 'string' ? [action.command] : []));
      const command = commands.size === 1 ? [...commands][0] : item.command;
      if (item.status === "inProgress" || item.status === "declined") return { kind: "command", command, status };
      if (stopped && item.status === 'failed' && typeof item.exitCode !== 'number' && output === '') return { kind: 'command', command, status: 'completed', output: 'Error: tool call aborted' };
      return { kind: "command", command, status: typeof item.exitCode === 'number' && item.exitCode !== 0 ? 'failed' : status, output: status === "completed" ? commandOutput(output, item.exitCode) : errorText(output) };
    }
    case "toolCall": {
      const error = isRecord(item.error) ? str(item.error.message) : undefined;
      return { kind: "tool", tool: String(item.tool).replace(/[^A-Za-z0-9_-]/g, "_"), args, status, ...resultFields(item, str(item.output), error) };
    }
    case "dynamicToolCall": {
      const parts = Array.isArray(item.contentItems) ? item.contentItems.filter(isRecord) : [];
      const texts = parts.filter((part) => part.type === "inputText").map((part) => String(part.text));
      const tool = String(item.tool);
      if (BROWSER_TOOLS.has(tool)) return { kind: "browser", tool, args, status, texts, images: parts.filter((part) => part.type === "inputImage").length };
      return { kind: "tool", tool, args, status, ...resultFields(item, texts.join(""), texts.join("")) };
    }
    case "mcpToolCall": {
      const result = isRecord(item.result) ? item.result : undefined;
      const parts = Array.isArray(result?.content) ? result.content : [];
      const texts = parts.flatMap((part) => (isRecord(part) && part.type === "text" ? [String(part.text)] : [])).join("\n");
      if (typeof item.mcpAppResourceUri === "string" && status === "completed") {
        return { kind: "mcp-app", server: item.server, tool: item.tool, resourceUri: item.mcpAppResourceUri, args, content: parts };
      }
      const error = isRecord(item.error) ? str(item.error.message) : undefined;
      return { kind: "tool", tool: mcpToolName(String(item.server), String(item.tool)), args, status, ...resultFields(item, texts, texts || error) };
    }
    case "webSearch": {
      const action = isRecord(item.action) ? item.action : {};
      return { kind: "search", query: str(action.query) || str(item.query) };
    }
    case "fileChange":
      return { kind: "tool", tool: "apply_patch", status };
    case "subAgentActivity": {
      const label = item.kind === "started" ? children.get(String(item.agentThreadId).toLowerCase()) : undefined;
      return label === undefined ? undefined : { kind: "subagent", label };
    }
    default:
      // 计划、审查模式等新界面没有对应显示的条目
      return undefined;
  }
}

function expectedSequence(messages: readonly LegacyMessage[], children: Children, staged: Staged): Item[] {
  const { items, push } = sequenceBuilder();
  messages.forEach((message, index) => {
    if (message.role === "user") {
      const skills = (message.skills ?? []).map((skill) => skill.name);
      const gestures = skills.map((name) => `/${name}`).join(" ");
      // 旧版把 Skill 与正文分开存，导入器按 `/<name>\n<正文>` 写进事件日志；新界面保留行内手势不再剥离。
      const text = gestures && !message.content.startsWith(`${gestures}\n`) && message.content !== gestures
        ? (message.content ? `${gestures}\n${message.content}` : gestures)
        : message.content;
      push({
        kind: "user",
        text,
        // 此比对只核对文件名；用户图片字节与持久化由导入器的 session_assets.rs 验证。
        files: (message.attachments ?? []).filter((attachment) => attachment.kind === "file").filter((_, file) => staged(message, file)).map((attachment) => attachment.name),
        skills,
      });
      if (messages[index + 1]?.role !== "assistant") push({ kind: "end", ending: "stopped other" });
      return;
    }
    if (message.role !== "assistant") return;
    const blocks = message.blocks?.length ? message.blocks : [
      ...(message.reasoning ? [{ type: "reasoning" as const, text: message.reasoning, startedAt: 0 }] : []),
      ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
    ];
    for (const block of blocks) {
      if ((block.type === "text" || block.type === "reasoning") && block.text) push({ kind: block.type, text: block.text });
      if (block.type === "tool") {
        const card = oldCard(block.item, children, message.status === 'stopped');
        if (card !== undefined) push(card);
      }
    }
    if (message.stockCardSnapshots?.length) push({ kind: "cards", count: message.stockCardSnapshots.length });
    const changes = message.turnChanges;
    if (changes?.files?.length) push({ kind: "changes", files: changes.files.map((file) => oldChangedFile(file, changes.cwd)) });
    push({ kind: "end", ending: endingOf(message) });
  });
  return items;
}

const BINARY_DIFF = /(^|\n)(Binary files .* differ|GIT binary patch)(\n|$)/;

/** 改动卡上显示的路径（两边的卡片同样按工作目录换算）。 */
function cardPath(path: string | null | undefined, cwd: string | undefined): string | undefined {
  if (!path) return undefined;
  return isFilePathOutsideRoots(path, { cwd }) ? displayExternalFilePath(path, cwd) : displayFilePath(path, { cwd });
}

/** 改动卡上的一个文件：显示的路径、变化类型、行数，以及界面直接提示、不读内容的二进制与超限。 */
function oldChangedFile(file: LegacyChangedFile, cwd: string | undefined): Item {
  return {
    kind: "file", path: cardPath(file.path, cwd), change: file.kind, added: file.added, removed: file.removed, oldPath: cardPath(file.oldPath, cwd),
    tooLarge: file.tooLarge === true, binary: file.diff !== undefined && BINARY_DIFF.test(file.diff),
  };
}

// ---- 新的一侧：新界面还原出的消息 ----

type NewItem = Record<string, unknown> & { type: string };

function newCard(item: NewItem): Item | undefined {
  const status = item.status === "completed" ? "completed" : "failed";
  const result = status === "completed" ? { output: str(item.output) ?? "" } : { error: isRecord(item.error) ? str(item.error.message) ?? "" : "" };
  switch (item.type) {
    case "commandExecution":
      return { kind: "command", command: item.command, status, output: str(item.aggregatedOutput) ?? "" };
    case "toolCall":
      // 委派成功的调用由子 agent 入口代替，不显示工具卡片
      if (item.tool === "subagent" && status === "completed") return undefined;
      return { kind: "tool", tool: item.tool, args: item.arguments, status, ...result };
    case "dynamicToolCall": {
      const parts = Array.isArray(item.contentItems) ? item.contentItems.filter(isRecord) : [];
      return { kind: "browser", tool: item.tool, args: item.arguments, status, texts: parts.filter((part) => part.type === "inputText").map((part) => part.text), images: parts.filter((part) => part.type === "inputImage").length };
    }
    case "mcpToolCall":
      return { kind: "mcp-app", server: item.server, tool: item.tool, resourceUri: item.resourceUri, args: item.arguments, content: isRecord(item.result) ? item.result.content : undefined };
    case "webSearch":
      return { kind: "search", query: item.query };
    default:
      return { kind: `unexpected ${item.type}` };
  }
}

/** 行情卡片快照的 id 要与新界面给卡片算的一致：「轮次 id:text-<第几个正文块>:<序号>」，那个正文块里有卡片。 */
function cardIdsAlign(message: Message): boolean {
  const texts = (message.blocks ?? []).filter((block) => block.type === "text");
  return (message.stockCardSnapshots ?? []).every((snapshot) => {
    const match = /^(.*):text-(\d+):(\d+)$/.exec(snapshot.cardId);
    const block = match === null ? undefined : texts[Number(match[2])];
    return match?.[1] === message.turnId && block !== undefined && "text" in block && block.text.includes("```stock-card");
  });
}

function actualSequence(messages: readonly Message[]): Item[] {
  const { items, push } = sequenceBuilder();
  for (const message of messages) {
    if (message.role === "user") {
      push({ kind: "user", text: message.content, files: (message.attachments ?? []).map((attachment) => attachment.name), skills: (message.skills ?? []).map((skill) => skill.name) });
    }
    if (message.role !== "assistant") continue;
    for (const block of message.blocks ?? []) {
      if ((block.type === "text" || block.type === "reasoning") && block.text) push({ kind: block.type, text: block.text });
      if (block.type === "tool") {
        const card = newCard(block.item as unknown as NewItem);
        if (card !== undefined) push(card);
      }
      if (block.type === "subagent") push({ kind: "subagent", label: block.label });
    }
    if (message.stockCardSnapshots?.length) push({ kind: "cards", count: message.stockCardSnapshots.length, aligned: cardIdsAlign(message) });
    const changes = message.turnChanges;
    if (changes !== undefined) {
      push({
        kind: "changes",
        files: changes.files.map((file) => ({
          kind: "file", path: cardPath(file.path, changes.cwd), change: file.kind, added: file.added, removed: file.removed, oldPath: cardPath(file.oldPath, changes.cwd),
          tooLarge: file.tooLarge === true, binary: file.binary === true,
        })),
      });
    }
    // 新界面的错误只带数据：导入写进去的原文在 error.message
    const error = message.error?.type === "known" ? undefined : message.error?.message;
    push({ kind: "end", ending: endingOf({ status: message.status, errorText: error, interruption: message.interruption }) });
  }
  return items;
}

/** 只报位置与种类：真实样本的内容不进测试输出。 */
function firstDifference(expected: readonly Item[], actual: readonly Item[]): string | undefined {
  const length = Math.max(expected.length, actual.length);
  for (let index = 0; index < length; index += 1) {
    const [a, b] = [expected[index], actual[index]];
    const fields = a === undefined ? [] : Object.keys(a).filter((key) => !isDeepStrictEqual(a[key], b?.[key]));
    if (a !== undefined && b !== undefined && a.kind === b.kind && fields.length === 0 && b.aligned !== false) continue;
    const kinds = `${a?.kind ?? "—"} vs ${b?.kind ?? "—"}`;
    return a?.kind === b?.kind ? `item ${String(index)}: ${kinds}, differs in ${fields.join(",") || "card ids"}` : `item ${String(index)}: ${kinds}`;
  }
  return undefined;
}

/** 改动卡两侧内容的核对结果：对上的、还原不出的（只允许修改的文件）、旧 diff 不合规无从核对的文件数，与对不上的。 */
interface ContentTally {
  same: number;
  unavailable: number;
  malformed: number;
  problems: string[];
}

/** 旧 diff 正向应用到改前；diff 本身不合规时为 undefined。 */
function patched(before: string, diff: string): string | false | undefined {
  try {
    return applyPatch(before, diff);
  } catch {
    return undefined;
  }
}

/** 一侧的全文：没有文件为空串；还原不出、存储里没有的为 undefined。 */
function sideText(side: unknown, saved: ReadonlyMap<string, string>): string | undefined {
  if (!isRecord(side)) return undefined;
  if (side.kind === "absent") return "";
  return side.kind === "capture" && typeof side.id === "string" ? saved.get(side.id) : undefined;
}

/** 按记录里的位置取两侧，旧 diff 正向应用到改前要得到改后（没有 unified 结构的 diff 本身就是全文）。 */
function checkContents(id: string, messages: readonly LegacyMessage[], events: readonly SessionEvent[], saved: ReadonlyMap<string, string>, tally: ContentTally): void {
  const summaries = messages.filter((message) => message.role === "assistant" && message.turnChanges?.files?.length).map((message) => message.turnChanges!);
  const records = events.filter((event) => event.type === "plugin:ftai/workspace-changes").map((event) => event.data as { files: Record<string, unknown>[] });
  if (records.length !== summaries.length) {
    tally.problems.push(`${id}: ${String(records.length)} change records for ${String(summaries.length)} summaries`);
    return;
  }
  records.forEach((record, index) => {
    for (const file of record.files) {
      // 记录里工作目录内的路径换成了相对路径，按显示的路径对上旧的文件
      const summary = summaries[index]!;
      const old = summary.files!.find((candidate) => cardPath(candidate.path, summary.cwd) === cardPath(String(file.path), String((record as { cwd?: unknown }).cwd)));
      if (old === undefined) {
        tally.problems.push(`${id}: change record ${String(index)} lists an unknown file`);
        continue;
      }
      if (file.binary === true || file.oversized === true) continue;
      const before = sideText(file.before, saved);
      const after = sideText(file.after, saved);
      if (before === undefined || after === undefined) {
        if (old.kind === "update") tally.unavailable += 1;
        else tally.problems.push(`${id}: change record ${String(index)} ${old.kind} file has no contents`);
        continue;
      }
      const diff = old.diff ?? "";
      const unified = /^(@@ |diff --git |--- |\+\+\+ )/m.test(diff);
      const result = unified ? patched(before, diff) : (old.kind === "add" ? after : before);
      if (result === undefined) tally.malformed += 1;
      else if (result === (unified ? after : diff)) tally.same += 1;
      else tally.problems.push(`${id}: change record ${String(index)} ${old.kind} file contents differ from the old diff`);
    }
  });
}

/** 一个会话的期望值：旧消息、子 agent 入口、TS 导入器写出的日志（不含会话头）与它的改动副本。 */
interface Expected {
  cwd: string | undefined;
  messages: LegacyMessage[];
  children: Children;
  events: SessionEvent[];
  saved: Map<string, string>;
}

function expectedOf(dir: string, id: string, entry: { messages: string; children: Record<string, string> }, captures: Record<string, string>): Expected {
  const history = JSON.parse(readFileSync(join(dir, entry.messages), "utf8")) as { cwd?: string; messages: LegacyMessage[] };
  const lines = readFileSync(join(dir, "session-logs", `${id}.jsonl`), "utf8").split("\n").filter((line) => line !== "");
  const prefix = `${id}/`;
  return {
    cwd: history.cwd,
    messages: history.messages,
    children: new Map(Object.entries(entry.children)),
    events: lines.slice(1).map((line) => JSON.parse(line) as SessionEvent),
    saved: new Map(Object.entries(captures).filter(([key]) => key.startsWith(prefix)).map(([key, content]) => [key.slice(prefix.length), content])),
  };
}

/** 一份样本里的全部会话交给新界面还原，与旧的一侧比较；子会话随父会话展开，工作目录没有时沿用父会话的。 */
function differences(sample: string): { sessions: number; children: number; problems: string[]; contents: ContentTally } {
  const dir = join(sample, "expected");
  const render = JSON.parse(readFileSync(join(dir, "render.json"), "utf8")) as Record<string, { messages: string; children: Record<string, string> }>;
  const captures = JSON.parse(readFileSync(join(dir, "session-logs/captures.json"), "utf8")) as Record<string, string>;
  const problems: string[] = [];
  const contents: ContentTally = { same: 0, unavailable: 0, malformed: 0, problems: [] };
  let children = 0;
  const staged = stagedIn(join(sample, "ftai"));
  const visit = (id: string, parentCwd: string): void => {
    const expected = expectedOf(dir, id, render[id]!, captures);
    const cwd = expected.cwd ?? parentCwd;
    checkContents(id, expected.messages, expected.events, expected.saved, contents);
    const problem = firstDifference(expectedSequence(expected.messages, expected.children, staged), actualSequence(messagesFromSessionEvents(id, cwd, expected.events)));
    if (problem !== undefined) problems.push(`${id} ${problem}`);
    for (const threadId of expected.children.keys()) {
      children += 1;
      visit(`${id}-${threadId}`, cwd);
    }
  };
  const top = Object.entries(render).filter(([, entry]) => entry.messages.startsWith("messages/")).map(([id]) => id);
  for (const id of top) visit(id, "/");
  return { sessions: top.length, children, problems, contents };
}

const samples = readdirSync(FIXTURES).sort().map((name) => [name, join(FIXTURES, name)] as const);

describe("导入的会话在新界面里的显示", () => {
  it.each(samples)("匿名化样本 %s", (_name, sample) => {
    const { sessions, children, problems, contents } = differences(sample);
    expect(sessions).toBeGreaterThan(0);
    expect(children).toBeGreaterThan(0);
    expect(problems).toEqual([]);
    expect(contents.same).toBeGreaterThan(0);
    expect(contents.problems).toEqual([]);
  });
});
