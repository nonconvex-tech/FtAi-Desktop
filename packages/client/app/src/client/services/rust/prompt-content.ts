/**
 * 一次发送交给宿主的提示词内容，以及从会话事件里的用户消息还原界面上的输入。
 *
 * 发送时的文本块依次是：
 * - 正文，前面加上用户选的 Skill 手势 `/<name>`（宿主据此注入 Skill 内容）；
 * - 引用与行评论的补充文本，先数据后指令（被引内容在前，针对它们的评论在后，见 lib/chat-turn-text.ts）。
 * 之后是图片与文件块，由宿主插件读本地路径暂存（见宿主插件 sessions 的 stageAttachments）。
 *
 * 还原时按同一约定拆开：补充文本还原成引用与行评论，其余文本是正文（去掉发送时加的 Skill 手势）；
 * 图片与文件块还原成附件，本地原路径已不可知，图片按宿主附件 id 读预览。
 */
import type { ContentBlock, SessionEvent } from "./session-events";
import type { QueuedPrompt } from "@/services/chat.service";
import type { AppLocale } from "@/i18n";
import type { ChatAttachment, ChatReference, ChatSkill, ChatUserInput, ReviewComment } from "@/types";
import { buildReferenceTurnPayload, referencesFromTurnPayload } from "@/lib/chat-reference";
import {
  REFERENCE_COMMENT_TEXT_TYPE,
  REFERENCE_TEXT_TYPE,
  REVIEW_COMMENT_TEXT_TYPE,
  REVIEW_SNAPSHOT_TEXT_TYPE,
  supplementalTurnTextType,
} from "@/lib/chat-turn-text";
import { buildReviewCommentTurnPayload, reviewCommentsFromTurnPayload } from "@/lib/review-comment";

export interface PromptTextInput {
  content: string;
  references: readonly ChatReference[];
  reviewComments: readonly ReviewComment[];
  skills: readonly ChatSkill[];
}

/** 正文前的 Skill 手势。宿主只认 kebab-case 的名字，Skill 目录里的名字本来就是这个形式。 */
function skillGestures(skills: readonly ChatSkill[]): string {
  return skills.map((skill) => `/${skill.name}`).join(" ");
}

/**
 * 一次发送的文本块，顺序见文件头。空的块不发送。
 * @param input - 正文与引用、行评论、Skill。
 * @param locale - 补充文本里给模型的说明用哪种语言。
 */
export function promptTexts(input: PromptTextInput, locale: AppLocale): string[] {
  const gestures = skillGestures(input.skills);
  const body = gestures && input.content ? `${gestures}\n${input.content}` : gestures || input.content;
  const quoted = buildReferenceTurnPayload(input.references, locale);
  const reviewed = buildReviewCommentTurnPayload(input.reviewComments, locale);
  return [body, quoted.referenceText, quoted.commentText, reviewed.snapshotText, reviewed.trustedText]
    .filter((text): text is string => Boolean(text));
}

/** 去掉发送时加在正文前的 Skill 手势（按调用顺序逐个匹配，匹配不上就停）。 */
function stripSkillGestures(text: string, skills: readonly string[]): string {
  let rest = text;
  for (const name of skills) {
    const gesture = `/${name}`;
    if (!rest.startsWith(gesture) || (rest.length > gesture.length && !/\s/.test(rest.charAt(gesture.length)))) break;
    rest = rest.slice(gesture.length).replace(/^[ \t]*\n?/, "");
  }
  return rest;
}

/**
 * 从一条用户消息的内容块还原界面上的输入。
 * @param blocks - 用户消息的内容块。
 * @param context - 所在会话、消息派生 id 用的前缀、消息时间，以及宿主随后为这条消息注入的 Skill 名字。
 */
export function userInputFromPrompt(
  blocks: readonly ContentBlock[],
  context: { sessionId: string; idPrefix: string; createdAt: number; skills: readonly string[] },
): ChatUserInput {
  let body = "";
  const supplemental = new Map<string, string>();
  const attachments: ChatAttachment[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      const type = supplementalTurnTextType(block.text);
      if (type === undefined) body += block.text;
      else supplemental.set(type, block.text);
    } else if (block.type === "image" || block.type === "file") {
      const { attachment } = block;
      attachments.push({
        id: `${context.idPrefix}${String(attachments.length)}`,
        kind: block.type,
        name: attachment.name ?? "",
        path: "",
        size: attachment.bytes,
        ...(block.type === "image" ? { mimeType: block.attachment.mediaType } : {}),
        hostAttachment: { sessionId: context.sessionId, attachmentId: attachment.attachmentId },
        createdAt: context.createdAt,
      });
    }
  }

  const referenceText = supplemental.get(REFERENCE_TEXT_TYPE);
  const references = referenceText === undefined
    ? null
    : referencesFromTurnPayload(referenceText, supplemental.get(REFERENCE_COMMENT_TEXT_TYPE), {
      idPrefix: `${context.idPrefix}reference:`,
      createdAt: context.createdAt,
    });
  const reviewText = supplemental.get(REVIEW_COMMENT_TEXT_TYPE);
  const snapshotText = supplemental.get(REVIEW_SNAPSHOT_TEXT_TYPE);
  const reviewComments = reviewText === undefined || snapshotText === undefined
    ? null
    : reviewCommentsFromTurnPayload(reviewText, snapshotText, context.createdAt);

  return {
    content: stripSkillGestures(body, context.skills),
    attachments,
    references: references ?? [],
    reviewComments: reviewComments ?? [],
    // 宿主只记 Skill 的名字，路径不可知
    skills: context.skills.map((name): ChatSkill => ({ id: name, name, displayName: name, path: "" })),
  };
}

/** 宿主队列（`inbox` 投影）里用户发出的消息：等着插进当前这一轮的在前，排队的在后。 */
export function queuedPrompts(sessionId: string, value: unknown): QueuedPrompt[] {
  type InboxMessage = SessionEvent<"user/message">["data"];
  const inbox = value as { "next-turn"?: unknown; "next-step"?: unknown } | null;
  const prompts: QueuedPrompt[] = [];
  for (const [list, steering] of [[inbox?.["next-step"], true], [inbox?.["next-turn"], false]] as const) {
    if (!Array.isArray(list)) continue;
    for (const message of list as InboxMessage[]) {
      if (message.source.kind !== "user") continue;
      const rpcId = "rpcId" in message.source && typeof message.source.rpcId === "string" ? message.source.rpcId : undefined;
      prompts.push({
        id: message.id,
        ...(rpcId === undefined ? {} : { clientUserMessageId: rpcId }),
        steering,
        input: userInputFromPrompt(message.content, { sessionId, idPrefix: `queued:${message.id}:`, createdAt: 0, skills: [] }),
      });
    }
  }
  return prompts;
}
