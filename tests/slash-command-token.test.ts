import { expect, it } from "vitest";
import { draftWithoutSlashToken } from "@/lib/slash-command";

/** 插件斜杠命令异步执行完才删命令文字：期间会话切走或文字被改过时不动，免得删掉用户新写的内容。 */
const token = { sessionId: "s1", start: 3, end: 9, text: "/inbox" };

it("命令文字还在原处时删掉它，保留前后的内容", () => {
  expect(draftWithoutSlashToken("ab /inbox", "s1", token)).toBe("ab ");
  expect(draftWithoutSlashToken("ab /inbox 后面", "s1", token)).toBe("ab  后面");
});

it("会话已切走或那段文字已被改过时不动", () => {
  expect(draftWithoutSlashToken("ab /inbox", "s2", token)).toBeNull();
  expect(draftWithoutSlashToken("ab /inbix", "s1", token)).toBeNull();
  expect(draftWithoutSlashToken("ab", "s1", token)).toBeNull();
});
