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
import { cn } from '@/lib/utils'
import { InverseButton } from './InverseButton'
import { AgentInteractionCard, INTERACTION_SCROLL, InteractionPanel, InteractionText } from './AgentInteractionCard'
import { QuestionOption, QuestionOptionButton, QuestionOptionLabel, QuestionOptionMarker } from './QuestionOption'
import { useInteractionStatus } from '@/composables/react/useInteractionStatus'
import { Markdown } from './Markdown'

const OPTION_LIST = cn(INTERACTION_SCROLL, 'flex flex-col gap-0.5')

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
  // 手写答案是否正在生效：多选只要有草稿，单选还要已切到手写。
  const manualActive = !!question && !!answer && !!answer.draft.trim() && (question.isMultiSelect || answer.manual)
  const manualOpen = manualActive || (!!question && focused === question.id)
  const title = reviewing
    ? t('chat.questions.reviewTitle')
    : (question?.header ?? t('chat.questions.title'))
  return (
    <AgentInteractionCard
      status={status}
      title={title}
      icon={IconMessageQuestion}
      actions={
        multiple && (
          <>
            <Button
              size="icon-xs"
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
              <IconChevronLeft aria-hidden />
            </Button>
            <span className="min-w-9 text-center text-xs leading-5 tabular-nums text-muted-foreground">
              {reviewing
                ? t('chat.questions.reviewProgress')
                : t('chat.questions.progress', {
                    current: form.step + 1,
                    total: count,
                  })}
            </span>
            <Button
              size="icon-xs"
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
              <IconChevronRight aria-hidden />
            </Button>
          </>
        )
      }
      footer={
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void interactions.answer(request, null)}
          >
            {t('chat.questions.continueDiscussion')}
          </Button>
          <InverseButton
            size="sm"
            disabled={
              reviewing ? !allQuestionsConfirmed(form, questions) : !ready
            }
            onClick={reviewing ? submit : confirm}
          >
            {advancing
              ? t('chat.questions.nextQuestion')
              : t('chat.questions.confirmAnswer')}
          </InverseButton>
        </>
      }
    >
      <div
        key={form.step}
        className="flex min-w-0 flex-col gap-2 animate-in fade-in-0 slide-in-from-right-1.5 animation-duration-160 ease-(--app-motion-ease) motion-reduce:animate-none"
      >
        {reviewing ? (
          <>
            <InteractionText>{t('chat.questions.reviewDescription')}</InteractionText>
            <div className={OPTION_LIST}>
              {questions.map((item, index) => (
                <QuestionOptionButton
                  key={item.id}
                  onClick={() =>
                    update((state) => ({
                      ...state,
                      step: index,
                      returnToReview: true,
                    }))
                  }
                >
                  <QuestionOptionMarker>{index + 1}</QuestionOptionMarker>
                  <QuestionOptionLabel
                    title={item.header}
                    description={
                      item.isSecret
                        ? t('chatContent.answerHidden')
                        : questionAnswers(item, form.answers[item.id]).join(
                            t('chat.questions.answerSeparator'),
                          ) || t('chat.questions.unanswered')
                    }
                  />
                  <span className="shrink-0 self-start text-xs leading-5 text-primary">
                    {t('chat.questions.edit')}
                  </span>
                </QuestionOptionButton>
              ))}
            </div>
          </>
        ) : (
          question &&
          answer && (
            <>
              <div className="flex min-w-0 items-baseline gap-2 text-sm leading-5">
                <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{question.question}</p>
                {question.isMultiSelect && <InteractionText>{t('chat.questions.multipleHint')}</InteractionText>}
              </div>
              {question.detail && (
                <InteractionPanel><Markdown source={question.detail} /></InteractionPanel>
              )}
              <div ref={options} className={OPTION_LIST}>
                {(question.options ?? []).map((option, index) => {
                  const selected =
                    (!answer.manual || question.isMultiSelect) &&
                    answer.selected.includes(option.label)
                  return (
                    <QuestionOptionButton
                      key={option.label}
                      active={selected}
                      aria-pressed={selected}
                      onClick={() =>
                        update((state) =>
                          chooseQuestionOption(state, question, option.label),
                        )
                      }
                    >
                      <QuestionOptionMarker active={selected}>
                        {question.isMultiSelect && selected ? <IconCheck aria-hidden /> : index + 1}
                      </QuestionOptionMarker>
                      <QuestionOptionLabel title={option.label} description={option.description} />
                    </QuestionOptionButton>
                  )
                })}
                {answer.custom.map((value) => (
                  <QuestionOption key={value} active>
                    <QuestionOptionMarker active><IconCheck aria-hidden /></QuestionOptionMarker>
                    <QuestionOptionLabel title={question.isSecret ? t('chatContent.answerHidden') : value} />
                    <Button
                      size="icon-xs"
                      variant="ghost"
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
                      <IconX aria-hidden />
                    </Button>
                  </QuestionOption>
                ))}
                <QuestionOption active={manualOpen} outlined={manualOpen} onPointerDownCapture={activateManual}>
                  <QuestionOptionMarker active={manualActive}><IconPencil aria-hidden /></QuestionOptionMarker>
                  {/* 嵌在选项行里的行内输入，不是表单字段：无边框无底色，聚焦由整行表达。 */}
                  <input
                    value={answer.draft}
                    type={question.isSecret ? 'password' : 'text'}
                    className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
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
                      size="icon-xs"
                      variant="ghost"
                      disabled={!answer.draft.trim()}
                      aria-label={t('chat.questions.addCustomAnswer')}
                      onClick={add}
                    >
                      <IconPlus aria-hidden />
                    </Button>
                  )}
                </QuestionOption>
              </div>
            </>
          )
        )}
      </div>
    </AgentInteractionCard>
  )
}
