import type { UserInputQuestion } from '@/types'

export type QuestionResolution = {
  answers?: Record<string, string[]>
  continued?: boolean
  interrupted?: boolean
  decided: true
}

export interface QuestionAnswer {
  selected: string[]
  custom: string[]
  draft: string
  manual: boolean
  confirmed: boolean
}
export interface QuestionForm {
  step: number
  returnToReview: boolean
  answers: Record<string, QuestionAnswer>
}
export function createQuestionForm(
  questions: readonly UserInputQuestion[],
): QuestionForm {
  return {
    step: 0,
    returnToReview: false,
    answers: Object.fromEntries(
      questions.map((question) => [
        question.id,
        {
          selected: [],
          custom: [],
          draft: '',
          manual: false,
          confirmed: false,
        },
      ]),
    ),
  }
}
export function questionAnswers(
  question: UserInputQuestion,
  answer: QuestionAnswer,
  includeDraft = false,
): string[] {
  const draft = answer.draft.trim()
  if (!question.isMultiSelect)
    return answer.manual && draft ? [draft] : [...answer.selected]
  return [
    ...new Set([
      ...answer.selected,
      ...answer.custom,
      ...(includeDraft && draft ? [draft] : []),
    ]),
  ]
}
export function editQuestionAnswer(
  form: QuestionForm,
  question: UserInputQuestion,
  patch: Partial<QuestionAnswer>,
): QuestionForm {
  return {
    ...form,
    answers: {
      ...form.answers,
      [question.id]: {
        ...form.answers[question.id],
        ...patch,
        confirmed: false,
      },
    },
  }
}
export function chooseQuestionOption(
  form: QuestionForm,
  question: UserInputQuestion,
  label: string,
): QuestionForm {
  const answer = form.answers[question.id]
  return editQuestionAnswer(form, question, {
    selected: question.isMultiSelect
      ? answer.selected.includes(label)
        ? answer.selected.filter((value) => value !== label)
        : [...answer.selected, label]
      : [label],
    ...(question.isMultiSelect ? {} : { manual: false }),
  })
}
export function addCustomAnswer(
  form: QuestionForm,
  question: UserInputQuestion,
): QuestionForm {
  const answer = form.answers[question.id],
    value = answer.draft.trim()
  return value
    ? editQuestionAnswer(form, question, {
        custom: [...new Set([...answer.custom, value])],
        draft: '',
      })
    : form
}
export function confirmQuestion(
  form: QuestionForm,
  question: UserInputQuestion,
): QuestionForm {
  if (!questionAnswers(question, form.answers[question.id], true).length)
    return form
  const next = question.isMultiSelect ? addCustomAnswer(form, question) : form
  return {
    ...next,
    answers: {
      ...next.answers,
      [question.id]: { ...next.answers[question.id], confirmed: true },
    },
  }
}
export function allQuestionsConfirmed(
  form: QuestionForm,
  questions: readonly UserInputQuestion[],
): boolean {
  return (
    questions.length > 0 &&
    questions.every((question) => form.answers[question.id].confirmed)
  )
}
/** 翻页可跳过未答题；最终复核必须回到第一个未确认的问题，不能默默提交空答案。 */
export function advanceQuestion(
  form: QuestionForm,
  questions: readonly UserInputQuestion[],
  confirm = false,
): QuestionForm {
  const question = questions[form.step]
  if (
    !question ||
    (confirm &&
      !questionAnswers(question, form.answers[question.id], true).length)
  )
    return form
  const next = confirmQuestion(form, question)
  if (next.returnToReview && confirm)
    return { ...next, step: questions.length, returnToReview: false }
  if (next.step < questions.length - 1) return { ...next, step: next.step + 1 }
  const unconfirmed = questions.findIndex(
    (item) => !next.answers[item.id].confirmed,
  )
  return { ...next, step: unconfirmed < 0 ? questions.length : unconfirmed }
}
