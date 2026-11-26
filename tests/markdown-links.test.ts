import { describe, expect, it } from "vitest";
import { parseMarkdownEditorTokens, parseSkillEditorTokens, serializeSessionMention, serializeSkillEditorToken, sessionReferenceUri, stripSkillEditorTokens } from "@/lib/markdown-links";

describe("stripSkillEditorTokens", () => {
  const alive = serializeSkillEditorToken("Alive", "/skills/alive/SKILL.md");
  const gone = serializeSkillEditorToken("Gone", "/skills/gone/SKILL.md");
  const value = `${alive} 查一下 ${gone} 行情`;

  it("默认剥掉全部 Skill chip 并合并多余空格", () => {
    expect(stripSkillEditorTokens(value)).toBe("查一下 行情");
  });

  it("传入路径集合时只剥掉这些 Skill，其余 chip 原样保留", () => {
    const stripped = stripSkillEditorTokens(value, new Set(["/skills/gone/SKILL.md"]));
    expect(stripped).toBe(`${alive} 查一下 行情`);
    expect(parseSkillEditorTokens(stripped).map((token) => token.skillPath)).toEqual(["/skills/alive/SKILL.md"]);
  });
});

describe("会话提及", () => {
  it("URI 与 0.12 的编码一致：会话 id 的 JSON 文本按 UTF-8 做 base64url、不补等号", () => {
    for (const id of ["s-1", "会话-中文", "a/b+c?"]) {
      expect(sessionReferenceUri(id)).toBe(`ftai-session:${Buffer.from(JSON.stringify(id), "utf8").toString("base64url")}`);
    }
  });

  it("历史会话里旧前缀的提及照常解析", () => {
    const legacy = `@[周报](dsh-session:${Buffer.from(JSON.stringify("s-1"), "utf8").toString("base64url")})`;
    expect(parseMarkdownEditorTokens(legacy)).toEqual([{ type: "sessionMention", label: "周报", sessionId: "s-1", serialized: legacy }]);
  });

  it("序列化成 0.12 的提及格式，标题里的反斜杠与右方括号转义，并能解析回来", () => {
    const mention = serializeSessionMention("周报 [草稿] \\ v2", "s-1");
    expect(mention).toBe(`@[周报 [草稿\\] \\\\ v2](${sessionReferenceUri("s-1")})`);
    expect(parseMarkdownEditorTokens(`看 ${mention} 里的结论`)).toEqual([
      { type: "text", value: "看 " },
      { type: "sessionMention", label: "周报 [草稿] \\ v2", sessionId: "s-1", serialized: mention },
      { type: "text", value: " 里的结论" },
    ]);
  });

  it("URI 解不开时按普通文本保留，不当作提及", () => {
    expect(parseMarkdownEditorTokens("@[x](ftai-session:@@)")).not.toContainEqual(expect.objectContaining({ type: "sessionMention" }));
  });
});
