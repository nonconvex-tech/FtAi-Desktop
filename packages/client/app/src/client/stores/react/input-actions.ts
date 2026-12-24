import { createStore } from "zustand/vanilla";
import { withReferenceComment } from "@/lib/chat-reference";
import { withText, type InputDraft } from "@/lib/input-draft";
import { serializeSkillEditorToken } from "@/lib/markdown-links";
import { createReviewComment, reviewCommentsConflict, type ReviewCommentDraft } from "@/lib/review-comment";
import { toChatSkill } from "@/lib/skill-presentation";
import type { ChatReference, ChatSkill, ReviewComment, Skill } from "@/types";

/** 一份草稿存在哪、怎么读写；`id` 是界面所在的会话。 */
export interface InputTarget {
  /** 没有这份草稿（会话不在了、不在编辑）时为 null。 */
  read(id: string): InputDraft | null;
  /** 只写给出的字段，存一份拷贝；不能写（已销毁、正在提交）时返回 false。 */
  write(id: string, patch: InputDraft): boolean;
  subscribe(listener: () => void): () => void;
  /** 会话此刻的 Skill 目录。 */
  skills(id: string): readonly Skill[];
}

/** 正在写哪条引用的评论；`quick` 是刚引用时的小输入条，`token` 每次打开都换。 */
export interface AnnotationRequest {
  sessionId: string;
  referenceId: string;
  quick: boolean;
  token: number;
}

/**
 * 对一份草稿能做的事。会话输入框（composer）与「编辑已发消息」（threads）各有一份，操作同名同义，
 * 芯片、批注卡与编辑区拿到哪一份就改哪一份，不必知道自己在哪。
 */
export function createInputActions(target: InputTarget, t: (key: string) => string) {
  const annotation = createStore<{ request: AnnotationRequest | null }>(() => ({ request: null }));
  let token = 0;
  function change(id: string, next: (draft: InputDraft) => InputDraft) {
    const draft = target.read(id);
    return !!draft && target.write(id, next(draft));
  }
  function setText(id: string, text: string, skills?: ChatSkill[]) {
    return change(id, (draft) => withText(draft, text, target.skills(id), t, skills));
  }
  function changeReferences(id: string, next: (references: ChatReference[]) => ChatReference[]) {
    return change(id, ({ draftReferences = [] }) => ({ draftReferences: next(draftReferences) }));
  }
  function closeAnnotation() {
    annotation.setState({ request: null });
  }
  return {
    draft: target.read,
    onDraftChange: target.subscribe,
    annotation,
    setText,
    /** 把选中的 Skill 放进正文的 `start` 到 `end`，返回光标该在的位置；放不进时为 null。 */
    addSkill(id: string, source: Skill, start: number, end: number) {
      const draft = target.read(id);
      if (!draft || !source.enabled || !source.path) return null;
      const skill = toChatSkill(source, t),
        chip = `${serializeSkillEditorToken(skill.displayName, skill.path)} `,
        text = draft.draft ?? "";
      setText(id, text.slice(0, start) + chip + text.slice(end), [...(draft.draftSkills ?? []), skill]);
      return start + chip.length;
    },
    addReference(id: string, reference: ChatReference) {
      return changeReferences(id, (references) => [...references, reference]);
    },
    removeReferences(id: string, ids: readonly string[]) {
      return changeReferences(id, (references) => references.filter((item) => !ids.includes(item.id)));
    },
    commentReference(id: string, referenceId: string, comment: string) {
      return changeReferences(id, (references) =>
        references.map((item) => (item.id === referenceId ? withReferenceComment(item, comment) : item)),
      );
    },
    /** 同一段代码只留一条评论，撞上时返回 null。 */
    addReviewComment(id: string, input: ReviewCommentDraft): ReviewComment | null {
      const comment = createReviewComment(input);
      if (!comment || target.read(id)?.draftReviewComments?.some((item) => reviewCommentsConflict(item, comment)))
        return null;
      return change(id, ({ draftReviewComments = [] }) => ({ draftReviewComments: [...draftReviewComments, comment] }))
        ? comment
        : null;
    },
    editReviewComment(id: string, commentId: string, comment: string) {
      return (
        !!comment.trim() &&
        change(id, ({ draftReviewComments = [] }) => ({
          draftReviewComments: draftReviewComments.map((item) => (item.id === commentId ? { ...item, comment } : item)),
        }))
      );
    },
    removeReviewComments(id: string, ids: readonly string[]) {
      return change(id, ({ draftReviewComments = [] }) => ({
        draftReviewComments: draftReviewComments.filter((item) => !ids.includes(item.id)),
      }));
    },
    editAnnotation(sessionId: string, referenceId: string, quick = false) {
      if (target.read(sessionId)?.draftReferences?.some((item) => item.id === referenceId))
        annotation.setState({ request: { sessionId, referenceId, quick, token: ++token } });
    },
    expandAnnotation() {
      const { request } = annotation.getState();
      if (request?.quick) annotation.setState({ request: { ...request, quick: false } });
    },
    closeAnnotation,
  };
}

export type InputActions = ReturnType<typeof createInputActions>;
