import { expect, it } from "vitest";
import { createMessageReference } from "@/lib/chat-reference";
import { hasInput, hasText, toPayload, withPrompt, withReturned, withText } from "@/lib/input-draft";
import { serializeSkillEditorToken } from "@/lib/markdown-links";
import type { Skill } from "@/types";

const t = (key: string) => key;
const skill = (name: string) => ({ id: name, name, configName: name, path: `/${name}`, enabled: true, description: "", createdAt: 0 }) satisfies Skill;
const chip = (name: string) => serializeSkillEditorToken(name, `/${name}`);
const file = { id: "f", kind: "file" as const, name: "a.xlsx", path: "/a.xlsx", createdAt: 1 };

it("只有认得出的 Skill 芯片也算有内容，但不算有正文；认不出的芯片与空白都不算", () => {
  const known = withText({}, chip("one"), [skill("one")], t);
  expect([hasInput(known), hasText(known)]).toEqual([true, false]);
  const unknown = withText({}, `${chip("gone")} \n`, [skill("one")], t);
  expect([hasInput(unknown), hasText(unknown), toPayload(unknown)]).toEqual([false, false, null]);
  expect(hasInput({ draftAttachments: [file] })).toBe(true);
});

it("接回的内容接在已有正文后面；一边为空时不留多余换行", () => {
  const payload = (text: string) => toPayload({ draft: text, draftAttachments: [file] })!;
  expect(withReturned({ draft: "正在写" }, payload("发过的")).draft).toBe("正在写\n发过的");
  expect(withReturned({ draft: "正在写" }, payload("")).draft).toBe("正在写");
  expect(withReturned({}, payload("发过的")).draft).toBe("发过的");
});

it("接回时不重复加还在草稿里的条目，去掉宿主保存的附件副本，Skill 只记一份", () => {
  const quote = createMessageReference({ messageId: "m", role: "assistant", content: "引用" });
  const sent = toPayload({ ...withText({}, chip("one") + chip("one"), [skill("one")], t), draftReferences: [quote], draftAttachments: [file] })!;
  sent.attachments.push({ ...file, id: "host", path: "", hostAttachment: { attachmentId: "h", sessionId: "s" } } as never);
  const draft = withReturned({ draftReferences: [quote] }, sent);
  expect(draft.draftReferences?.map((item) => item.id)).toEqual([quote.id]);
  expect(draft.draftAttachments?.map((item) => item.id)).toEqual(["f"]);
  expect(draft.draftSkills?.map((item) => item.path)).toEqual(["/one"]);
});

it("输入历史最近的在前，空正文与重复的上一条不记，最多留 50 条", () => {
  expect(withPrompt(["旧"], " 新 ")).toEqual(["新", "旧"]);
  expect(withPrompt(["旧"], " \n")).toEqual(["旧"]);
  expect(withPrompt(["旧", "更旧"], "旧")).toEqual(["旧", "更旧"]);
  expect(withPrompt(Array.from({ length: 50 }, (_, index) => `${index}`), "新")).toHaveLength(50);
});
