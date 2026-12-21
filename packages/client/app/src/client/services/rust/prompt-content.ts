/**
 * 一次发送交给宿主的提示词内容，以及从会话事件里的用户消息还原界面上的输入。
 *
 * 发送时的文本块依次是：
 * - 正文，用户选的 Skill 已按原位以内联 `/<name>` 手势留在正文中（若有未写入正文的 Skill，再补到正文前，宿主据此注入 Skill 内容）；
 * - 引用与行评论的补充文本，先数据后指令（被引内容在前，针对它们的评论在后，见 lib/chat-turn-text.ts）。
 * 之后是图片与文件块，由宿主插件读本地路径暂存（见宿主插件 sessions 的 stageAttachments）。
 *
 * 还原时按同一约定拆开：补充文本还原成引用与行评论，其余文本原样保留为正文（包含行内 `/<name>` 手势，气泡内联渲染为 Skill 芯片）；
 * 图片与文件块还原成附件，本地原路径已不可知，图片按宿主附件 id 读预览。
 */
import type { ContentBlock } from "./session-events";
import type { QueueView } from "./protocol";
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
import { extractSkillGestureNames } from "@/lib/skill-gestures";

export interface PromptTextInput {
  content: string;
  references: readonly ChatReference[];
  reviewComments: readonly ReviewComment[];
  skills: readonly ChatSkill[];
}

/** 补齐尚未以内联 `/<name>` 形式出现在正文里的 Skill 手势（兼容直接传 skills 的调用与历史重试）。 */
function missingSkillGestures(content: string, skills: readonly ChatSkill[]): string {
  if (!skills.length) return "";
  const present = new Set(extractSkillGestureNames(content));
  const missing: string[] = [];
  for (const skill of skills) {
    if (!present.has(skill.name)) {
      present.add(skill.name);
      missing.push(`/${skill.name}`);
    }
  }
  return missing.join(" ");
}

/**
 * 一次发送的文本块，顺序见文件头。空的块不发送。
 * @param input - 正文与引用、行评论、Skill。
 * @param locale - 补充文本里给模型的说明用哪种语言。
 */
export function promptTexts(input: PromptTextInput, locale: AppLocale): string[] {
  const gestures = missingSkillGestures(input.content, input.skills);
  const body = gestures && input.content ? `${gestures}\n${input.content}` : gestures || input.content;
  const quoted = buildReferenceTurnPayload(input.references, locale);
  const reviewed = buildReviewCommentTurnPayload(input.reviewComments, locale);
  return [body, quoted.referenceText, quoted.commentText, reviewed.snapshotText, reviewed.trustedText]
    .filter((text): text is string => Boolean(text));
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
    } else if (block.type === "image") {
      const { attachment } = block;
      attachments.push({
        id: `${context.idPrefix}${String(attachments.length)}`,
        kind: "image",
        name: attachment.name ?? "",
        path: "",
        size: attachment.bytes,
        mimeType: attachment.mediaType,
        hostAttachment: { sessionId: context.sessionId, attachmentId: attachment.attachmentId },
        createdAt: context.createdAt,
      });
    } else if (block.type === "file") {
      const { attachment } = block;
      const localPath = "path" in attachment && typeof attachment.path === "string" ? attachment.path : "";
      attachments.push({
        id: `${context.idPrefix}${String(attachments.length)}`,
        kind: "file",
        name: attachment.name ?? "",
        path: localPath,
        size: attachment.bytes,
        ...(localPath || !attachment.attachmentId
          ? {}
          : { hostAttachment: { sessionId: context.sessionId, attachmentId: attachment.attachmentId } }),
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
    content: body,
    attachments,
    references: references ?? [],
    reviewComments: reviewComments ?? [],
    // 宿主只记 Skill 的名字，路径由界面按当前会话目录反查补全
    skills: context.skills.map((name): ChatSkill => ({ id: name, name, displayName: name, path: "" })),
  };
}

/** 宿主队列（`inbox` 投影）里用户发出的消息：等着插进当前这一轮的在前，排队的在后。 */
export function queuedPrompts(sessionId: string, inbox: QueueView["inbox"] | null | undefined): QueuedPrompt[] {
  const prompts: QueuedPrompt[] = [];
  // 远程控制时队列可能来自旧版宿主，字段缺失按空队列处理，不让整个会话视图报错
  for (const [list, steering] of [[inbox?.["next-step"], true], [inbox?.["next-turn"], false]] as const) {
    if (!Array.isArray(list)) continue;
    for (const message of list) {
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
