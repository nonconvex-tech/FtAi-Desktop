/**
 * 宿主的向用户提问（`ask_user_question`）与界面提问卡片之间的转换。
 *
 * 卡片对每个问题回答一组字符串：选中的选项标签，或用户自己写的内容。宿主的回答把两者分开：
 * `selected` 是选项标签，`custom` 是自己写的内容。宿主总允许自己写，所以卡片的每个问题都带「其他」。
 */
import type { AskUserQuestionAnswer, AskUserQuestionItem } from "./session-events";
import type { UserInputQuestion } from "@/types";

/** 宿主的问题换成卡片的问题。 */
export function cardQuestion(item: Omit<AskUserQuestionItem, "intent">): UserInputQuestion {
  return {
    id: item.id,
    header: item.header ?? "",
    question: item.question,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    isOther: true,
    ...(item.multiSelect === undefined ? {} : { isMultiSelect: item.multiSelect }),
    ...(item.options === undefined ? {} : { options: item.options }),
  };
}

/** 工具调用参数里的问题：与宿主请界面作答时给的问题只差多选字段的命名（参数里是 `multi_select`）。 */
export type AskUserQuestionArgument = Omit<AskUserQuestionItem, "multiSelect"> & { multi_select?: boolean };

/** 工具调用参数里的问题换成卡片的问题，历史里的提问摘要用。 */
export function cardQuestionFromArgument({ multi_select, ...item }: AskUserQuestionArgument): UserInputQuestion {
  return cardQuestion({ ...item, ...(multi_select === undefined ? {} : { multiSelect: multi_select }) });
}

/** 卡片的回答换成宿主的回答：是选项标签的算选中，其余合起来算自己写的内容。没回答的问题记为空选择。 */
export function hostAnswer(questions: readonly Pick<AskUserQuestionItem, "id" | "options">[], answers: Readonly<Record<string, readonly string[]>>): AskUserQuestionAnswer {
  return {
    answers: questions.map((question) => {
      const labels = new Set((question.options ?? []).map((option) => option.label));
      const values = answers[question.id] ?? [];
      const custom = values.filter((value) => !labels.has(value)).join("\n");
      return { id: question.id, selected: values.filter((value) => labels.has(value)), ...(custom ? { custom } : {}) };
    }),
  };
}

/** 宿主的回答换回卡片的回答，历史里的提问摘要用。 */
export function cardAnswers(answer: AskUserQuestionAnswer): Record<string, string[]> {
  return Object.fromEntries(answer.answers.map((item) => [item.id, [...item.selected, ...(item.custom ? [item.custom] : [])]]));
}
