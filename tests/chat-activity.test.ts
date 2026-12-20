import { describe, expect, it } from "vitest";
import type { ChatBlock, ChatItem } from "@/types";
import { browserScreenshotAttachmentUrl } from "@/lib/chat-browser-activity";
import { activityEntriesImages, activitySummary, currentActivityStep, groupActivityBlocks, mergeConsecutiveActivityEntries, mergeConsecutiveToolItems, toolActivityKind, toolFilePath, type ActivityGroup, type ComputerActivityGroup } from "@/lib/chat-activity";

type Status = "inProgress" | "completed" | "failed";
const command = (id: string, status: Status = "completed"): ChatItem => ({ type: "commandExecution", id, command: "ls", cwd: "/w", status, aggregatedOutput: "", durationMs: null });
const call = (id: string, tool: string, args: Record<string, unknown> = {}, status: Status = "completed"): ChatItem => ({ type: "toolCall", id, tool, arguments: args as never, status, output: null, error: null, durationMs: null });
const browser = (id: string, tool = "browser_click", args: Record<string, unknown> = { tabId: "browser:a1" }, status: Status = "completed"): ChatItem => ({ type: "dynamicToolCall", id, namespace: "ftai_browser", tool, arguments: args as never, status, contentItems: null, success: true, durationMs: null });
const tool = (item: ChatItem): ChatBlock => ({ type: "tool", item });
const text = (value: string): ChatBlock => ({ type: "text", text: value, itemId: value });
const reasoning = (itemId: string): ChatBlock => ({ type: "reasoning", itemId, text: "…", startedAt: 0, endedAt: 1 });
const shape = (blocks: readonly ChatBlock[]) => groupActivityBlocks(blocks).map((block) => block.type === "activityGroup" ? `group(${block.entries.length})` : block.type);

describe("执行轨迹分组", () => {
  it("两段正文之间连续两步及以上才成组，只有一步的照常单独一行", () => {
    expect(shape([text("a"), tool(command("c1")), tool(command("c2")), text("b"), tool(command("c3")), text("c")]))
      .toEqual(["text", "group(2)", "text", "tool", "text"]);
  });

  it("思考夹在步骤之间不打断分组，也不算步骤", () => {
    expect(shape([tool(command("c1")), reasoning("r1"), tool(command("c2"))])).toEqual(["group(3)"]);
    expect(shape([reasoning("r1"), tool(command("c1")), reasoning("r2")])).toEqual(["reasoning", "tool", "reasoning"]);
  });

  it("发送的文件、上下文压缩、MCP App、错误与提问结果单独成行并打断分组；浏览器截图与相邻步骤一起折进活动组", () => {
    const screenshot = browser("shot", "browser_screenshot");
    expect(shape([tool(command("c1")), tool(screenshot), tool(command("c2"))])).toEqual(["group(3)"]);
    const sendFile: ChatItem = { type: "dynamicToolCall", id: "send", namespace: "ftai_app", tool: "send_file", arguments: {}, status: "completed", contentItems: null, success: true, durationMs: null };
    const compaction: ChatItem = { type: "contextCompaction", id: "compact", status: "completed" };
    const app = { type: "mcpToolCall", id: "app", server: "s", tool: "t", status: "completed", arguments: {}, resourceUri: "ui://x", result: { content: [] }, durationMs: null } as unknown as ChatItem;
    for (const middle of [tool(sendFile), tool(compaction), tool(app), { type: "error", text: "boom" } as ChatBlock]) {
      expect(shape([tool(command("c1")), middle, tool(command("c2"))])).toEqual(["tool", middle.type, "tool"]);
    }
  });

  it("启动子 Agent 和跑命令一样是一步，参与分组；组头只数启动成了的，没启动成的算一次工具调用", () => {
    const started = call("a1", "subagent", { description: "查资料" }), forked = call("a2", "subagent_fork", { description: "核对" });
    const failed = call("a3", "subagent", { description: "失败" }, "failed");
    expect(toolActivityKind(started)).toBe("agent");
    expect(shape([tool(command("c1")), tool(started), tool(forked)])).toEqual(["group(3)"]);
    expect(activitySummary([tool(command("c1")), tool(started), tool(forked), tool(failed)] as never)).toEqual([
      { kind: "command", count: 1 }, { kind: "agent", count: 2 }, { kind: "tool", count: 1 },
    ]);
  });

  it("子 Agent 的回报与结束和思考一样夹在步骤之间：不打断分组，不算步骤，也不进组头摘要", () => {
    const note = (itemId: string, event: "message" | "settled"): ChatBlock => ({ type: "subagentNote", itemId, subAgentSessionId: "child", event, text: event === "message" ? "report" : "" });
    expect(shape([tool(command("c1")), note("n1", "message"), tool(command("c2"))])).toEqual(["group(3)"]);
    // 只有回报与结束、或只有一步时不成组，各自单独一行
    expect(shape([note("n1", "message"), note("n2", "settled")])).toEqual(["subagentNote", "subagentNote"]);
    expect(shape([tool(command("c1")), note("n1", "settled")])).toEqual(["tool", "subagentNote"]);
    const [group] = groupActivityBlocks([tool(command("c1")), note("n1", "message"), tool(command("c2"))]) as ActivityGroup[];
    expect(activitySummary(group.entries)).toEqual([{ kind: "command", count: 2 }]);
    expect(currentActivityStep(group.entries)).toMatchObject({ type: "tool", item: { id: "c2" } });
  });

  it("相邻的无标题浏览器调用先合成一步再参与分组；组的 key 取第一步，追加步骤时不变", () => {
    const blocks = [tool(browser("b1")), tool(browser("b2")), tool(command("c1"))];
    const [group] = groupActivityBlocks(blocks) as ActivityGroup[];
    expect(group.entries.map((entry) => entry.type)).toEqual(["browserActivity", "tool"]);
    expect(group.key).toBe("activity:b1");
    expect((groupActivityBlocks([...blocks, tool(command("c2"))])[0] as ActivityGroup).key).toBe("activity:b1");
    // 只有浏览器的一段合成一步，不再套一层组
    expect(shape([tool(browser("b1")), tool(browser("b2"))])).toEqual(["browserActivity"]);
  });
});

describe("组头摘要", () => {
  it("按固定顺序只列出现过的类别；读取与编辑按不同文件计，MCP 并进其他工具", () => {
    const entries = groupActivityBlocks([
      tool(command("c1")),
      tool(call("r1", "read", { file_path: "/w/a.ts" })),
      tool(call("r2", "read", { file_path: "/w/a.ts" })),
      tool(call("r3", "read", { path: "/w/b.ts" })),
      tool(call("e1", "edit", { file_path: "/w/a.ts" })),
      tool(call("m1", "mcp__fin__quote")),
      tool(call("x1", "present")),
      tool(command("c2")),
    ]).flatMap((block) => block.type === "activityGroup" ? block.entries : []);
    expect(activitySummary(entries)).toEqual([
      { kind: "edit", count: 1 },
      { kind: "read", count: 2 },
      { kind: "command", count: 2 },
      { kind: "tool", count: 2 },
    ]);
  });

  it("浏览器不计数，按用到的浏览器给出", () => {
    const [group] = groupActivityBlocks([tool(browser("b1")), tool(browser("b2", "browser_click", { tabId: "external:instance-a:1" })), tool(command("c1"))]) as ActivityGroup[];
    expect(activitySummary(group.entries)).toEqual([{ kind: "command", count: 1 }, { kind: "browser", browser: "mixed" }]);
  });

  it("组头显示的那一步：最后一个还在跑的，没有就取最近的一步", () => {
    const [running] = groupActivityBlocks([tool(command("c1", "inProgress")), tool(command("c2")), reasoning("r")]) as ActivityGroup[];
    expect(currentActivityStep(running.entries)).toMatchObject({ type: "tool", item: { id: "c1" } });
    const [idle] = groupActivityBlocks([tool(command("c1")), tool(command("c2")), reasoning("r")]) as ActivityGroup[];
    expect(currentActivityStep(idle.entries)).toMatchObject({ type: "tool", item: { id: "c2" } });
  });
});

describe("工具种类", () => {
  it("内置工具、联网、数据、MCP 与浏览器各有种类，未知工具归为其他", () => {
    expect([
      command("c"), call("w", "write"), call("i", "read_image"), call("g", "grep"), call("s", "web_search"), call("f", "web_fetch"),
      call("d", "data_query"), call("ds", "data_search"), call("m", "mcp__fin__quote"), browser("b"), call("o", "present"),
      { type: "todoList", id: "t", todos: [], status: "completed" } as ChatItem,
    ].map(toolActivityKind)).toEqual(["command", "edit", "read", "search", "webSearch", "webFetch", "data", "data", "mcp", "browser", "tool", "todo"]);
  });

  it("文件路径取 file_path，0.12 的会话退回 path", () => {
    expect(toolFilePath(call("a", "read", { file_path: "/a", path: "/b" }))).toBe("/a");
    expect(toolFilePath(call("b", "read", { path: "/b" }))).toBe("/b");
    expect(toolFilePath(call("c", "read", { file_path: "" }))).toBeUndefined();
    expect(toolFilePath(command("d"))).toBeUndefined();
  });

  it("轨迹缩略图汇总：收集图片读取与浏览器截图，并对同一宿主附件保序去重", () => {
    const shotSame: ChatItem = {
      type: "dynamicToolCall", id: "s1", namespace: "ftai_browser", tool: "browser_screenshot", arguments: {}, status: "completed",
      contentItems: [{ type: "inputImage", imageUrl: browserScreenshotAttachmentUrl("sess-1", "sha256:same") }], success: true, durationMs: 1,
    };
    const readSame: ChatItem = {
      ...call("r1", "read_image", { file_path: "/w/screenshot.png" }),
      resultImages: [{ sessionId: "sess-1", attachmentId: "sha256:same" }],
    };
    const readOther: ChatItem = {
      ...call("r2", "read_image", { file_path: "/w/12-run-end.png" }),
      resultImages: [{ sessionId: "sess-1", attachmentId: "sha256:other" }],
    };
    const [group] = groupActivityBlocks([tool(shotSame), tool(readSame), tool(readOther)]) as ActivityGroup[];
    expect(activityEntriesImages(group.entries, "/w")).toEqual([
      { key: "attachment:sess-1:sha256:same", source: browserScreenshotAttachmentUrl("sess-1", "sha256:same"), attachment: { sessionId: "sess-1", attachmentId: "sha256:same" }, kind: "screenshot" },
      { key: "attachment:sess-1:sha256:other", attachment: { sessionId: "sess-1", attachmentId: "sha256:other" }, kind: "toolImage", label: "12-run-end.png" },
    ]);
  });
});

describe("普通模式折叠与调试模式还原", () => {
  it("普通模式隐藏 tool_search、合并连续电脑操控并吸收临时截图缩略图；调试模式保留全部原始步骤", () => {
    const searchTools = call("ts1", "tool_search", { query: "select:computer_hover" });
    const getState = call("cu1", "computer_get_app_state", { app: "Antigravity" });
    const shot1: ChatItem = {
      ...call("img1", "read_image", { file_path: "../../AppData/Local/Temp/ftai-cu-dev-screenshots/window-1-0.jpg" }),
      resultImages: [{ sessionId: "sess-1", attachmentId: "sha256:shot1" }],
    };
    const hover1 = call("cu2", "computer_hover", { element: 1 });
    const hover2 = call("cu3", "computer_hover", { element: 2 });
    const hover3 = call("cu4", "computer_hover", { element: 3 });
    const shot2: ChatItem = {
      ...call("img2", "read_image", { file_path: "../../AppData/Local/Temp/ftai-cu-dev-screenshots/window-1-3.jpg" }),
      resultImages: [{ sessionId: "sess-1", attachmentId: "sha256:shot2" }],
    };
    const blocks: ChatBlock[] = [
      tool(searchTools),
      tool(getState),
      tool(shot1),
      tool(hover1),
      tool(hover2),
      tool(hover3),
      tool(shot2),
    ];

    // 普通模式：整段折叠为单个 computerActivity（4 步有效电脑操控），缩略图完整保留
    const compact = groupActivityBlocks(blocks);
    expect(compact).toHaveLength(1);
    const cuGroup = compact[0] as ComputerActivityGroup;
    expect(cuGroup.type).toBe("computerActivity");
    expect(cuGroup.items.map((item) => item.id)).toEqual(["cu1", "cu2", "cu3", "cu4"]);
    expect(activityEntriesImages([cuGroup], "/w").map((img) => img.key)).toEqual([
      "attachment:sess-1:sha256:shot1",
      "attachment:sess-1:sha256:shot2",
    ]);
    // 展开后连续 3 次 computer_hover 合并为一条 mergedTools
    const mergedRows = mergeConsecutiveToolItems(cuGroup.items);
    expect(mergedRows.map((row) => ("type" in row && row.type === "mergedTools" ? `merged(${row.tool}:${row.items.length})` : row.id))).toEqual([
      "cu1",
      "merged(computer_hover:3)",
    ]);

    // 调试模式：不隐藏 tool_search / 临时截图，也不折叠电脑操控子组
    const debug = groupActivityBlocks(blocks, { debugMode: true });
    expect(debug).toHaveLength(1);
    const debugGroup = debug[0] as ActivityGroup;
    expect(debugGroup.type).toBe("activityGroup");
    expect(debugGroup.entries).toHaveLength(7);
    expect(activitySummary(debugGroup.entries)).toEqual([
      { kind: "read", count: 2 },
      { kind: "computer", count: 4 },
      { kind: "tool", count: 1 },
    ]);
  });

  it("失败的 tool_search 即使在普通模式也保留；活动组内连续同类读文件合并为一条", () => {
    const failedSearch = call("ts-fail", "tool_search", { query: "x" }, "failed");
    const r1 = call("r1", "read", { file_path: "/w/a.ts" });
    const r2 = call("r2", "read", { file_path: "/w/b.ts" });
    const [group] = groupActivityBlocks([tool(failedSearch), tool(r1), tool(r2)]) as ActivityGroup[];
    expect(group.entries).toHaveLength(3);
    const displayRows = mergeConsecutiveActivityEntries(group.entries);
    expect(displayRows.map((row) => row.type === "mergedTools" ? `merged(${row.tool}:${row.items.length})` : row.type)).toEqual([
      "tool",
      "merged(read:2)",
    ]);
  });

  it("重复读同一批文件时按路径去重以对齐组头数量；整组只有一类合并行时直接平铺不再套壳", () => {
    const reads = [
      call("r1", "read", { file_path: "/w/src/lib.rs" }),
      call("r2", "read", { file_path: "/w/src/scheduler.rs" }),
      call("r3", "read", { file_path: "/w/src/state.rs" }),
      call("r4", "read", { file_path: "/w/Cargo.toml" }),
      call("r5", "read", { file_path: "/w/Cargo.toml" }),
      call("r6", "read", { file_path: "/w/src/lib.rs" }),
      call("r7", "read", { file_path: "/w/src/scheduler.rs" }),
      call("r8", "read", { file_path: "/w/src/state.rs" }),
    ];
    // 整组全是读文件：组头「读取了 4 个文件」，展开直接平铺 4 条唯一文件，不套「等 8 项 / 等 4 项」
    const [readOnlyGroup] = groupActivityBlocks(reads.map(tool)) as ActivityGroup[];
    expect(activitySummary(readOnlyGroup.entries)).toEqual([{ kind: "read", count: 4 }]);
    const flatRows = mergeConsecutiveActivityEntries(readOnlyGroup.entries);
    expect(flatRows.map((row) => row.type === "tool" ? row.item.id : row.type)).toEqual(["r1", "r2", "r3", "r4"]);

    // 混合其他步骤时保留折叠行，但去重后数量与组头一致（4 项而非 8 项）
    const [mixedGroup] = groupActivityBlocks([...reads.map(tool), tool(command("c1"))]) as ActivityGroup[];
    expect(activitySummary(mixedGroup.entries)).toEqual([{ kind: "read", count: 4 }, { kind: "command", count: 1 }]);
    const mixedRows = mergeConsecutiveActivityEntries(mixedGroup.entries);
    expect(mixedRows.map((row) => row.type === "mergedTools" ? `merged(${row.tool}:${row.items.length})` : row.type)).toEqual([
      "merged(read:4)",
      "tool",
    ]);

    // 连续多次读同一个文件去重后只剩 1 条，不生成长度为 1 的 mergedTools
    const [sameFileGroup] = groupActivityBlocks([
      tool(call("s1", "read", { file_path: "/w/only.rs" })),
      tool(call("s2", "read", { file_path: "/w/only.rs" })),
      tool(command("c2")),
    ]) as ActivityGroup[];
    expect(mergeConsecutiveActivityEntries(sameFileGroup.entries).map((row) => row.type === "tool" ? row.item.id : row.type)).toEqual([
      "s1",
      "c2",
    ]);
  });

  it("exec（及历史 run_code）编排壳在普通模式下无论有无子调用一律隐去，失败或调试模式保留", () => {
    const withSubCalls: ChatItem = { ...call("ec1", "exec", { code: "..." }), meta: { subCalls: [{ id: "sub1" }] } };
    const legacyWithSubCalls: ChatItem = { ...call("rc1", "run_code", { code: "..." }), meta: { subCalls: [{ id: "sub2" }] } };
    const runningShell = call("ec2", "exec", { code: "..." }, "inProgress");
    const pureCompute: ChatItem = { ...call("ec3", "exec", { code: "return 1+1" }), meta: { subCalls: [] } };
    const failedShell = call("ec4", "exec", { code: "throw 1" }, "failed");
    const subRead1 = call("sub1", "read", { file_path: "/w/a.rs" });
    const subRead2 = call("sub2", "read", { file_path: "/w/b.rs" });

    // 普通模式：隐藏所有未失败的 exec/run_code（含纯计算/读状态），只呈现原生子工具卡片
    const normal = groupActivityBlocks([
      tool(withSubCalls),
      tool(subRead1),
      tool(legacyWithSubCalls),
      tool(subRead2),
      tool(runningShell),
      tool(pureCompute),
    ]);
    expect(normal).toHaveLength(1);
    const group = normal[0] as ActivityGroup;
    expect(group.entries.map((e) => e.type === "tool" ? e.item.id : e.type)).toEqual(["sub1", "sub2"]);

    // 失败的 exec 在普通模式保留，纯计算（成功）隐藏
    const kept = groupActivityBlocks([tool(pureCompute), tool(failedShell)]);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.type === "tool" ? kept[0]!.item.id : kept[0]!.type).toEqual("ec4");

    // 调试模式保留所有 exec 壳
    const debug = groupActivityBlocks([tool(withSubCalls), tool(pureCompute), tool(subRead1), tool(subRead2)], { debugMode: true });
    expect((debug[0] as ActivityGroup).entries.map((e) => e.type === "tool" ? e.item.id : e.type)).toEqual(["ec1", "ec3", "sub1", "sub2"]);
  });
});
