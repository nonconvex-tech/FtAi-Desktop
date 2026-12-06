import { useRef, useState } from 'react'
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconMessageQuestion,
  IconPencil,
  IconPlus,
  IconX,
} from '@tabler/icons-react'
import { useStore } from 'zustand'
import type { ChatQuestionRequest } from '@/services/chat.service'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import {
  addCustomAnswer,
  advanceQuestion,
  allQuestionsConfirmed,
  chooseQuestionOption,
  confirmQuestion,
  editQuestionAnswer,
  questionAnswers,
  type QuestionForm,
} from '@/stores/react/question-form'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { AgentInteractionCard } from './AgentInteractionCard'
import { useInteractionStatus } from '@/composables/react/useInteractionStatus'
import { Markdown } from './Markdown'

/** 未提交答案归请求所有；切会话只卸载视图，答案与翻页位置不丢失。 */
export function QuestionCard({
  request,
}: {
  request: ChatQuestionRequest & { type: 'question' }
}) {
  const { interactions } = useApplication(),
    { t } = useCoreMessages()
  const current = useStore(interactions.store, (state) => state.forms.get(request))
  const status = useInteractionStatus(request)
  const [focused, setFocused] = useState<string | null>(null)
  const options = useRef<HTMLDivElement>(null)
  // 答完后请求连同表单一起移出，浮层仍要播离场动画：沿用最后一份表单渲染，此时整卡已 inert。
  const latest = useRef(current)
  if (current) latest.current = current
  const form = current ?? latest.current
  if (!form) return null
  const questions = request.questions,
    count = questions.length,
    multiple = count > 1
  const reviewing = multiple && form.step === count,
    // 多题答题阶段只有非末题显示「下一题」；末题、单题与复核页仍按「确认答案」表达提交。
    advancing = multiple && !reviewing && form.step < count - 1,
    question = questions[form.step]
  const answer = question ? form.answers[question.id] : undefined
  const ready =
    !!question && !!answer && questionAnswers(question, answer, true).length > 0
  const update = (edit: (state: QuestionForm) => QuestionForm) =>
    interactions.updateForm(request, edit)
  const submit = () => {
    const current = interactions.store.getState().forms.get(request)
    // 设备断开时送不过去：答案留在卡上，连回来再提交
    if (!current || !allQuestionsConfirmed(current, questions) || status.blocked) return
    void interactions.answer(
      request,
      Object.fromEntries(
        questions.map((item) => [
          item.id,
          questionAnswers(item, current.answers[item.id]),
        ]),
      ),
    )
  }
  function confirm() {
    if (!question || !ready) return
    update((state) =>
      multiple
        ? advanceQuestion(state, questions, true)
        : confirmQuestion(state, question),
    )
    if (!multiple) submit()
  }
  const add = () => {
    if (!question) return
    update((state) => addCustomAnswer(state, question))
    // 同步渲染后只滚本张卡的选项区，不牵动聊天或重新挂载输入框。
    queueMicrotask(() =>
      options.current?.scrollTo({
        top: options.current.scrollHeight,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
      }),
    )
  }
  // 单选题已有手写草稿时，按下手写行或聚焦输入框都切到手写答案（取消选项高亮）。
  function activateManual() {
    if (!question || !answer || question.isMultiSelect || !answer.draft.trim()) return
    update((state) => editQuestionAnswer(state, question, { manual: true }))
  }
  const title = reviewing
    ? t('chat.questions.reviewTitle')
    : (question?.header ?? t('chat.questions.title'))
  return (
    <AgentInteractionCard
      status={status}
      title={title}
      icon={
        <IconMessageQuestion
          className="agent-interaction-header-icon"
          aria-hidden
        />
      }
      actions={
        multiple && (
          <>
            <Button
              size="icon-2xs"
              variant="ghost"
              disabled={form.step === 0}
              aria-label={t('chat.questions.previous')}
              onClick={() =>
                update((state) => {
                  const next = question
                    ? confirmQuestion(state, question)
                    : state
                  return { ...next, step: Math.max(0, state.step - 1) }
                })
              }
            >
              <IconChevronLeft className="size-3.5" aria-hidden />
            </Button>
            <span className="agent-interaction-progress">
              {reviewing
                ? t('chat.questions.reviewProgress')
                : t('chat.questions.progress', {
                    current: form.step + 1,
                    total: count,
                  })}
            </span>
            <Button
              size="icon-2xs"
              variant="ghost"
              aria-label={t('chat.questions.next')}
              disabled={
                reviewing ||
                (form.step === count - 1 &&
                  !questions.every((item, index) =>
                    index === form.step
                      ? ready
                      : form.answers[item.id].confirmed,
                  ))
              }
              onClick={() =>
                update((state) => advanceQuestion(state, questions))
              }
            >
              <IconChevronRight className="size-3.5" aria-hidden />
            </Button>
          </>
        )
      }
      footer={
        <>
          <Button
            size="icon-2xs"
            variant="outline"
            className="agent-interaction-button"
            onClick={() => void interactions.answer(request, null)}
          >
            {t('chat.questions.continueDiscussion')}
          </Button>
          <Button
            size="icon-2xs"
            className="agent-interaction-button agent-interaction-primary-button"
            disabled={
              reviewing ? !allQuestionsConfirmed(form, questions) : !ready
            }
            onClick={reviewing ? submit : confirm}
          >
            {advancing
              ? t('chat.questions.nextQuestion')
              : t('chat.questions.confirmAnswer')}
          </Button>
        </>
      }
    >
      <div
        key={form.step}
        className="agent-interaction-page agent-interaction-content"
      >
        {reviewing ? (
          <>
            <p className="agent-interaction-description">
              {t('chat.questions.reviewDescription')}
            </p>
            <div className="agent-interaction-scroll-area agent-interaction-option-list">
              {questions.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  className="agent-interaction-option"
                  onClick={() =>
                    update((state) => ({
                      ...state,
                      step: index,
                      returnToReview: true,
                    }))
                  }
                >
                  <span className="agent-interaction-option-marker">
                    {index + 1}
                  </span>
                  <span className="agent-interaction-option-content">
                    <span className="agent-interaction-option-title">
                      {item.header}
                    </span>
                    <span className="agent-interaction-option-description">
                      {item.isSecret
                        ? t('chatContent.answerHidden')
                        : questionAnswers(item, form.answers[item.id]).join(
                            t('chat.questions.answerSeparator'),
                          ) || t('chat.questions.unanswered')}
                    </span>
                  </span>
                  <span className="agent-interaction-option-action">
                    {t('chat.questions.edit')}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          question &&
          answer && (
            <>
              <div className="agent-interaction-question-body">
                <p>{question.question}</p>
                {question.isMultiSelect && (
                  <span className="agent-interaction-meta">
                    {t('chat.questions.multipleHint')}
                  </span>
                )}
              </div>
              {question.detail && (
                <div className="agent-interaction-panel">
                  <div className="agent-interaction-scroll-area agent-interaction-markdown">
                    <Markdown source={question.detail} />
                  </div>
                </div>
              )}
              <div
                ref={options}
                className="agent-interaction-scroll-area agent-interaction-option-list"
              >
                {(question.options ?? []).map((option, index) => {
                  const selected =
                    (!answer.manual || question.isMultiSelect) &&
                    answer.selected.includes(option.label)
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={
                        'agent-interaction-option ' +
                        (selected ? 'is-selected' : '')
                      }
                      aria-pressed={selected}
                      onClick={() =>
                        update((state) =>
                          chooseQuestionOption(state, question, option.label),
                        )
                      }
                    >
                      <span
                        className={
                          'agent-interaction-option-marker ' +
                          (selected ? 'is-selected' : '')
                        }
                      >
                        {question.isMultiSelect && selected ? (
                          <IconCheck className="size-3" aria-hidden />
                        ) : (
                          index + 1
                        )}
                      </span>
                      <span className="agent-interaction-option-content">
                        <span className="agent-interaction-option-title">
                          {option.label}
                        </span>
                        {option.description && (
                          <span className="agent-interaction-option-description">
                            {option.description}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
                {answer.custom.map((value) => (
                  <div
                    key={value}
                    className="agent-interaction-option is-selected"
                  >
                    <span className="agent-interaction-option-marker is-selected">
                      <IconCheck className="size-3" aria-hidden />
                    </span>
                    <span className="agent-interaction-option-title flex-1">
                      {question.isSecret
                        ? t('chatContent.answerHidden')
                        : value}
                    </span>
                    <Button
                      size="icon-2xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label={t('chat.questions.removeCustomAnswer', {
                        answer: question.isSecret
                          ? t('chatContent.answerHidden')
                          : value,
                      })}
                      onClick={() =>
                        update((state) =>
                          editQuestionAnswer(state, question, {
                            custom: state.answers[question.id].custom.filter(
                              (item) => item !== value,
                            ),
                          }),
                        )
                      }
                    >
                      <IconX className="size-3.5" aria-hidden />
                    </Button>
                  </div>
                ))}
                <div
                  className={
                    'agent-interaction-option ' +
                    (focused === question.id ||
                    (answer.draft.trim() &&
                      (question.isMultiSelect || answer.manual))
                      ? 'is-highlighted'
                      : '')
                  }
                  onPointerDownCapture={activateManual}
                >
                  <span
                    className={
                      'agent-interaction-option-marker ' +
                      (answer.draft.trim() &&
                      (question.isMultiSelect || answer.manual)
                        ? 'is-selected'
                        : '')
                    }
                  >
                    <IconPencil
                      className="agent-interaction-manual-icon"
                      aria-hidden
                    />
                  </span>
                  <Input
                    value={answer.draft}
                    type={question.isSecret ? 'password' : 'text'}
                    className="agent-interaction-manual-input h-5 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-0"
                    placeholder={t('chat.questions.manualInputPlaceholder')}
                    aria-label={t('chat.questions.manualInputPlaceholder')}
                    onFocus={() => {
                      setFocused(question.id)
                      activateManual()
                    }}
                    onBlur={() => setFocused(null)}
                    onChange={(event) => {
                      const draft = event.target.value
                      update((state) =>
                        editQuestionAnswer(state, question, {
                          draft,
                          ...(!question.isMultiSelect
                            ? { manual: !!draft.trim() }
                            : {}),
                        }),
                      )
                    }}
                    onKeyDown={(event) => {
                      // 中文上屏的 Enter 不提交答案或新增条目；下一次非组合输入才执行。
                      if (
                        event.key !== 'Enter' ||
                        event.nativeEvent.isComposing ||
                        event.nativeEvent.keyCode === 229
                      )
                        return
                      event.preventDefault()
                      event.stopPropagation()
                      if (question.isMultiSelect) add()
                      else confirm()
                    }}
                  />
                  {question.isMultiSelect && (
                    <Button
                      size="icon-2xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      disabled={!answer.draft.trim()}
                      aria-label={t('chat.questions.addCustomAnswer')}
                      onClick={add}
                    >
                      <IconPlus className="size-3.5" aria-hidden />
                    </Button>
                  )}
                </div>
              </div>
            </>
          )
        )}
      </div>
    </AgentInteractionCard>
  )
}
