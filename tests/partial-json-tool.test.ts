import { describe, expect, it } from "vitest";
import {
  PartialToolArgsScanner,
  STREAMING_TOOL_PREVIEW_MAX_CHARS,
  STREAMING_TOOL_PREVIEW_MIN_BYTES,
} from "@/lib/partial-json-tool";
import { estimateTextTokens } from "@/lib/chat-token-estimate";

describe("PartialToolArgsScanner", () => {
  it("跨分片正确解码路径、说明与拆分转义（含代理项 emoji）并实时累计 token 估算", () => {
    const scanner = new PartialToolArgsScanner("write");
    const raw = '{"file_path":"src/slides_\\uD83D\\uDE80.py","content":"print(\\"hi\\nworld\\")"}';
    // 按 3 字符拆成极碎分片，覆盖 `\uD83D` + `\uDE80` 与 `\"` 跨分片边界
    for (let i = 0; i < raw.length; i += 3) {
      scanner.push(raw.slice(i, i + 3));
    }
    const snap = scanner.snapshot();
    expect(snap.args.file_path).toBe("src/slides_🚀.py");
    expect(snap.bytes).toBe(new TextEncoder().encode(raw).length);
    expect(snap.estimatedTokens).toBe(estimateTextTokens(raw));
    // 小于 2 KB 门槛时不返回展开预览
    expect(snap.bytes).toBeLessThan(STREAMING_TOOL_PREVIEW_MIN_BYTES);
    expect(snap.preview).toBeUndefined();
  });

  it("大字段在前、file_path 在后时也能准确跳过嵌套结构并提取后置元数据", () => {
    const scanner = new PartialToolArgsScanner("write");
    const body = "line = 'hello world'\n".repeat(160);
    const raw = JSON.stringify({ nested: { a: [1, "x\"y", { b: true }] }, content: body, file_path: "out/deck.py" });
    scanner.push(raw.slice(0, 1200));
    expect(scanner.snapshot().args.file_path).toBeUndefined();
    scanner.push(raw.slice(1200));
    const snap = scanner.snapshot();
    expect(snap.args.file_path).toBe("out/deck.py");
    expect(snap.bytes).toBeGreaterThanOrEqual(STREAMING_TOOL_PREVIEW_MIN_BYTES);
    expect(snap.preview).toContain("line = 'hello world'");
  });

  it("超过 4 KB 时裁剪为有界尾部预览并从完整行头开始", () => {
    const scanner = new PartialToolArgsScanner("write");
    const lines = Array.from({ length: 400 }, (_, i) => `slide_${String(i).padStart(3, "0")} = "content payload ${i}"`).join("\n");
    const raw = JSON.stringify({ file_path: "make_ppt.py", content: lines });
    // 分多批推进，触发内部滑窗裁剪
    for (let i = 0; i < raw.length; i += 512) {
      scanner.push(raw.slice(i, i + 512));
    }
    const snap = scanner.snapshot();
    expect(snap.preview).toBeDefined();
    expect(snap.previewTruncated).toBe(true);
    expect(snap.preview!.length).toBeLessThanOrEqual(STREAMING_TOOL_PREVIEW_MAX_CHARS);
    // 尾部包含最后一行，且开头不残留半截行
    expect(snap.preview!).toContain("slide_399");
    expect(snap.preview!.startsWith("slide_")).toBe(true);
  });

  it("edit 切到 new_string 时用新内容替换 old_string 预览；非预览工具不输出 preview", () => {
    const editScanner = new PartialToolArgsScanner("edit");
    const oldBody = "old_line()\n".repeat(250);
    const newBody = "new_line()\n".repeat(250);
    editScanner.push(JSON.stringify({ file_path: "a.py", old_string: oldBody, new_string: newBody }));
    const editSnap = editScanner.snapshot();
    expect(editSnap.args.file_path).toBe("a.py");
    expect(editSnap.preview).toContain("new_line()");
    expect(editSnap.preview).not.toContain("old_line()");

    const mcpScanner = new PartialToolArgsScanner("mcp__demo__bulk");
    mcpScanner.push(JSON.stringify({ display_title: "批量导入", payload: "x".repeat(3000) }));
    const mcpSnap = mcpScanner.snapshot();
    expect(mcpSnap.args.display_title).toBe("批量导入");
    expect(mcpSnap.bytes).toBeGreaterThanOrEqual(STREAMING_TOOL_PREVIEW_MIN_BYTES);
    expect(mcpSnap.preview).toBeUndefined();
  });

  it("bash 在缺少 description 时提取 command 前缀作为摘要并在超过 2 KB 后提供预览", () => {
    const scanner = new PartialToolArgsScanner("bash");
    const cmd = `cat <<'EOF' > ppt.py\n${"x = 1\n".repeat(450)}EOF`;
    scanner.push(JSON.stringify({ command: cmd }));
    const snap = scanner.snapshot();
    expect(typeof snap.args.command).toBe("string");
    expect((snap.args.command as string).startsWith("cat <<'EOF' > ppt.py")).toBe(true);
    expect((snap.args.command as string).length).toBeLessThanOrEqual(240);
    expect(snap.preview).toContain("EOF");
  });
});
