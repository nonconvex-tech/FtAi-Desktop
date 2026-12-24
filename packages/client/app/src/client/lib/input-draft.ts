import type { QueuedMessagePayload } from "@/lib/message-queue";
import type { SessionDraft, Skill } from "@/types";
import { cloneChatReferences } from "./chat-reference";
import { parseSkillEditorTokens, stripSkillEditorTokens } from "./markdown-links";
import { inlineSkillGestures } from "./skill-gestures";
import { toChatSkill } from "./skill-presentation";

/**
 * 一份还没发出去的输入。会话输入框与「编辑已发消息」用同一种，字段名沿用落盘的 {@link SessionDraft}。
 * 这里是它的全部规则：有没有内容、发出去是什么样、发走后剩什么、没发成怎么接回来。
 * `with…` 只返回变了的字段：打字时引用等数组原样不动，只看引用的界面不会被唤醒。
 */
export type InputDraft = Pick<
  SessionDraft,
  "draft" | "draftAttachments" | "draftReferences" | "draftReviewComments" | "draftSkills"
>;

const PROMPT_HISTORY_LIMIT = 50;

/** 去掉 Skill 芯片后还有没有正文。每次按键都会算，没有芯片时不解析。 */
export function hasText({ draft: text = "" }: InputDraft): boolean {
  return /\S/.test(text.includes("](skill://") ? stripSkillEditorTokens(text) : text);
}

/** 有没有能发的内容：正文、附件、引用、审阅评论，或认得出的 Skill。 */
export function hasInput(draft: InputDraft): boolean {
  if (draft.draftAttachments?.length || draft.draftReferences?.length || draft.draftReviewComments?.length)
    return true;
  return hasText(draft) || skillsInText(draft).length > 0;
}

/** 正文里的 Skill 芯片对应的 Skill，按出现顺序；同一个出现几次就触发几次。 */
function skillsInText({ draft: text = "", draftSkills = [] }: InputDraft) {
  if (!draftSkills.length) return [];
  return parseSkillEditorTokens(text).flatMap((token) => {
    const skill = draftSkills.find((item) => item.path === token.skillPath);
    return skill ? [{ ...skill }] : [];
  });
}

/**
 * 换正文，结构化的 Skill 跟着芯片走：芯片没了就去掉，粘贴或拖进来的芯片从会话已启用的 Skill 里补上。
 * @param catalog - 会话此刻的 Skill 目录。
 * @param skills - 换正文之前认得的 Skill，缺省是草稿里现有的。
 */
export function withText(
  draft: InputDraft,
  text: string,
  catalog: readonly Skill[],
  t: (key: string) => string,
  skills = draft.draftSkills ?? [],
): InputDraft {
  const paths = new Set(parseSkillEditorTokens(text).map((token) => token.skillPath));
  const kept = skills.filter((skill) => paths.has(skill.path));
  for (const skill of kept) paths.delete(skill.path);
  for (const path of paths) {
    const found = catalog.find((item) => item.enabled && item.path === path);
    if (found) kept.push(toChatSkill(found, t));
  }
  return { draft: text, draftSkills: kept };
}

/** 冻结成要发出去的一份，之后改草稿不影响它；没有内容时为 null。 */
export function toPayload(draft: InputDraft): QueuedMessagePayload | null {
  if (!hasInput(draft)) return null;
  const { draft: editorContent = "" } = draft;
  return {
    editorContent,
    // Skill 芯片原位换成 `/<name>`，发给宿主的与气泡里显示的位置一致
    content: inlineSkillGestures(editorContent, draft.draftSkills ?? []),
    attachments: structuredClone(draft.draftAttachments ?? []),
    references: cloneChatReferences(draft.draftReferences ?? []),
    reviewComments: structuredClone(draft.draftReviewComments ?? []),
    skills: skillsInText(draft),
  };
}

/** 发走之后草稿里剩下的：等应答期间又改过的正文、附件与引用留着，不当成已经发走。审阅评论何时清由调用方决定。 */
export function withoutSent(draft: InputDraft, sent: QueuedMessagePayload): InputDraft {
  const rest = <T>(items: readonly T[] = [], gone: readonly T[]) => {
    const keys = new Set(gone.map((item) => JSON.stringify(item)));
    return items.filter((item) => !keys.has(JSON.stringify(item)));
  };
  return {
    ...((draft.draft ?? "") === sent.editorContent ? { draft: "", draftSkills: [] } : {}),
    draftAttachments: rest(draft.draftAttachments, sent.attachments),
    draftReferences: rest(draft.draftReferences, sent.references),
  };
}

export function withoutComments(draft: InputDraft, ids: readonly string[]): InputDraft {
  return { draftReviewComments: draft.draftReviewComments?.filter((item) => !ids.includes(item.id)) };
}

/**
 * 没发成的、从队列撤回的接回草稿：正文接在已有内容后面，不覆盖用户正在写的；还在草稿里的条目不重复加。
 * 宿主保存的附件副本（重启后才出现）不能再从输入框发送，接回时去掉。
 */
export function withReturned(draft: InputDraft, returned: QueuedMessagePayload): InputDraft {
  const join = <T>(key: (item: T) => string, current: readonly T[] = [], added: readonly T[]) => {
    const keys = new Set(current.map(key));
    return [...current, ...structuredClone(added.filter((item) => !keys.has(key(item)) && keys.add(key(item))))];
  };
  const id = (item: { id: string }) => item.id;
  return {
    draft: [draft.draft, returned.editorContent].filter((text) => text?.trim()).join("\n"),
    draftAttachments: join(id, draft.draftAttachments, returned.attachments.filter((item) => !item.hostAttachment)),
    draftReferences: join(id, draft.draftReferences, returned.references),
    draftReviewComments: join(id, draft.draftReviewComments, returned.reviewComments),
    draftSkills: join((skill) => skill.path, draft.draftSkills, returned.skills),
  };
}

/** 发过的正文记进输入历史，最近的在前。 */
export function withPrompt(history: readonly string[] = [], text: string): string[] {
  const prompt = text.trim();
  return (prompt ? [prompt, ...history] : [...history]).slice(0, PROMPT_HISTORY_LIMIT);
}
