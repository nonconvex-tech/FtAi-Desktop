import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { IconCheck, IconChevronRight, IconCircleCheck, IconFileText, IconLoader2, IconPhotoPlus, IconX } from '@tabler/icons-react'
import {
  Button,
  Input,
  Textarea,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  useMessages,
  useChat,
} from '@ftai/plugin-sdk/app'
import { useAccount } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { FeedbackPreviewItem, FeedbackSessionPreview } from '../../types.ts'
import { FEEDBACK_IMAGE_MAX_BYTES, FEEDBACK_IMAGE_TYPES, FEEDBACK_MAX_IMAGES } from '../limits.ts'
import { FEEDBACK_DETAILS_MAX, type Feedback } from './runtime.ts'

type Snapshot = ReturnType<Feedback['getSnapshot']>
type Messages = Pick<MessageScope, 't' | 'n'>

/** 16px 方框里居中 14px 对勾，禁用时整个方框变淡。 */
function Check({ checked, disabled, onChange, children }: { checked: boolean; disabled?: boolean; onChange(value: boolean): void; children: ReactNode }) {
  return <label className="flex min-w-0 items-start gap-2.5 text-sm">
    <span className={`relative mt-0.5 flex size-4 shrink-0 items-center justify-center ${disabled ? 'opacity-50' : ''}`}>
      <input type="checkbox" className="absolute inset-0 size-4 appearance-none rounded-sm border border-input bg-background checked:border-primary checked:bg-primary soft-ring focus-visible:soft-ring-active disabled:cursor-not-allowed" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      {checked && <IconCheck aria-hidden="true" className="pointer-events-none relative size-3.5 text-primary-foreground" />}
    </span>
    <span className="min-w-0">{children}</span>
  </label>
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="space-y-2"><h3 className="text-sm font-medium">{title}</h3>{children}</section>
}

function FieldError({ id, message }: { id?: string; message: string }) {
  return message ? <p id={id} role="alert" className="text-xs text-destructive">{message}</p> : null
}

/** 会话日志的大小：1 MB 以下按 KB 取整（至少 1 KB），以上保留一位小数。 */
function fileSize(bytes: number, { n }: Messages) {
  return bytes >= 1024 * 1024
    ? n(bytes / 1024 / 1024, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 })
    : n(Math.max(bytes / 1024, 1), { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 0 })
}

function previewSummary(preview: FeedbackSessionPreview, messages: Messages) {
  const { t, n } = messages
  const count = preview.items.filter(item => item.kind === 'user' || item.kind === 'assistant').length
  const tools = preview.items.filter(item => item.kind === 'tool').length
  return [
    t('preview.messages', { count: n(count) }, count),
    t('preview.tools', { count: n(tools) }, tools),
    fileSize(preview.bytes, messages),
  ].join(' · ')
}

/** 可展开的一行：附加的上下文与工具调用默认收起，展开看原文。 */
function Disclosure({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  return <details className="group/details">
    <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-sm py-0.5 text-xs text-muted-foreground soft-ring hover:text-foreground focus-visible:soft-ring-active [&::-webkit-details-marker]:hidden">
      <IconChevronRight className="size-3.5 shrink-0 group-open/details:rotate-90" aria-hidden="true" />{summary}
    </summary>
    <div className="mt-1.5 space-y-1.5 pl-5">{children}</div>
  </details>
}

function Raw({ label, text }: { label?: string; text: string }) {
  return <div className="space-y-1">
    {label && <p className="text-2xs text-muted-foreground">{label}</p>}
    <pre className="whitespace-pre-wrap break-all rounded-md border border-code-block-border bg-code-block px-2.5 py-2 font-mono text-2xs leading-4">{text}</pre>
  </div>
}

function PreviewItem({ item, messages: { t, n } }: { item: FeedbackPreviewItem; messages: Messages }) {
  const truncated = item.truncated && <p className="text-2xs text-muted-foreground">{t('preview.truncated')}</p>
  switch (item.kind) {
    case 'user':
    case 'assistant':
      return <div className="space-y-0.5">
        <p className="text-xs text-muted-foreground">{t(item.kind === 'user' ? 'preview.you' : 'preview.assistant')}</p>
        {item.text && <p className="whitespace-pre-wrap break-words text-sm">{item.text}</p>}
        {item.kind === 'user' && item.images > 0 && <p className="text-xs text-muted-foreground">{t('preview.images', { count: n(item.images) }, item.images)}</p>}
        {truncated}
      </div>
    case 'context':
      return <Disclosure summary={t('preview.context')}><Raw text={item.text} />{truncated}</Disclosure>
    case 'tool':
      return <Disclosure summary={<><span className="shrink-0 font-mono text-foreground">{item.name}</span><span className="min-w-0 truncate font-mono">{item.input}</span></>}>
        <Raw label={t('preview.toolInput')} text={item.input} />
        {item.output && <Raw label={t('preview.toolOutput')} text={item.output} />}
        {truncated}
      </Disclosure>
  }
}

/** 预览页：顶部摘要与说明，下面按会话顺序列出会发送的内容。重读期间保留上一次的结果。 */
function PreviewView({ runtime, state, messages }: { runtime: Feedback; state: Snapshot; messages: Messages }) {
  const { t } = messages, preview = state.preview
  const title = preview?.title ? t('preview.sessionTitle', { title: preview.title }) : t('preview.untitled')
  return <>
    <DialogHeader>
      <DialogTitle>{t('preview.title')}</DialogTitle>
      <DialogDescription className="leading-5">{preview ? <>{title} · {previewSummary(preview, messages)}<br />{t('preview.note')}</> : t('preview.description')}</DialogDescription>
    </DialogHeader>
    {preview ? <div className="space-y-3 overflow-y-auto border-t border-border/60 pr-1 pt-3">
      {preview.items.length === 0 ? <p className="py-6 text-center text-xs text-muted-foreground">{t('preview.empty')}</p> : preview.items.map((item, index) => <PreviewItem key={index} item={item} messages={messages} />)}
    </div> : <div className="flex flex-col items-center justify-center gap-3 py-10 text-center text-xs text-muted-foreground">
      {state.previewStatus === 'failed'
        ? <><p>{t('errors.sessionUnavailable')}</p><Button variant="outline" size="lg" onClick={() => runtime.setView('preview')}>{t('preview.retry')}</Button></>
        : <><IconLoader2 className="size-4 animate-spin" aria-hidden="true" /><p>{t('preview.loading')}</p></>}
    </div>}
    <DialogFooter><Button size="xl" variant="outline" onClick={() => runtime.setView('form')}>{t('preview.back')}</Button></DialogFooter>
  </>
}

export function createDialog(runtime: Feedback, messages: MessageScope) {
  return function FeedbackDialog() {
    const scope = useMessages(messages), { t, n } = scope, account = useAccount(), workspace = useChat()
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot), picker = useRef<HTMLInputElement>(null), [dragActive, setDragActive] = useState(false)
    const subject = account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId]) : null
    useLayoutEffect(() => {
      runtime.setIdentity(subject ? { key: subject, email: account.user!.email } : null)
    }, [subject, account.user?.email])
    useLayoutEffect(() => () => runtime.setIdentity(null), [])
    useLayoutEffect(() => { runtime.setSession(workspace.hostSessionId) }, [workspace.hostSessionId])
    useEffect(() => {
      if (!state.open) return
      // 模态弹窗拥有粘贴；只拦图片，文本仍交给输入框。关闭与 StrictMode 重挂时撤掉监听。
      const paste = (event: ClipboardEvent) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
        if (!files.length || state.submitting || state.submitted || state.view !== 'form') return
        event.preventDefault(); runtime.addImages(files)
      }
      document.addEventListener('paste', paste)
      return () => document.removeEventListener('paste', paste)
    }, [state.open, state.submitting, state.submitted, state.view])
    useEffect(() => { if (!state.open) setDragActive(false) }, [state.open])
    const params = { max: n(FEEDBACK_MAX_IMAGES), size: n(FEEDBACK_IMAGE_MAX_BYTES / 1024 / 1024) }
    const sessionTitle = state.preview?.title
    const canSubmit = state.content.trim().length > 0 && !state.submitting

    let body: ReactNode
    if (state.submitted) {
      body = <>
        <DialogHeader><DialogTitle>{t('title')}</DialogTitle><DialogDescription className="sr-only">{t('submittedHint')}</DialogDescription></DialogHeader>
        <div className="flex flex-col items-center gap-2 py-6 text-center"><IconCircleCheck className="size-8 text-success" aria-hidden="true" /><p className="text-sm font-medium">{t('submitted')}</p><p className="text-xs text-muted-foreground">{t('submittedHint')}</p></div>
        <DialogFooter><Button size="xl" variant="primary" onClick={() => runtime.setOpen(false)}>{t('done')}</Button></DialogFooter>
      </>
    } else if (state.view === 'preview') {
      body = <PreviewView runtime={runtime} state={state} messages={scope} />
    } else {
      body = <>
        <DialogHeader><DialogTitle>{t('title')}</DialogTitle><DialogDescription className="leading-5">{t('description')}</DialogDescription></DialogHeader>
        <div className="space-y-5 overflow-y-auto pr-1">
          <Textarea className="min-h-32 resize-y" value={state.content} onChange={event => runtime.edit({ content: event.target.value })} placeholder={t('contentPlaceholder')} aria-label={t('contentLabel')} maxLength={FEEDBACK_DETAILS_MAX} disabled={state.submitting} />
          <div className="space-y-1.5">
            <div className="flex flex-wrap gap-2" onDragOver={event => { event.preventDefault(); setDragActive(true) }} onDragLeave={() => setDragActive(false)} onDrop={event => { event.preventDefault(); setDragActive(false); runtime.addImages(Array.from(event.dataTransfer.files)) }}>
              {state.images.map(image => <div key={image.key} className="relative size-20 shrink-0"><img src={image.previewUrl} alt={image.file.name} className="size-full rounded-md border border-border/70 object-cover" /><button type="button" className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-[var(--surface-card-shadow)] hover:text-foreground soft-ring focus-visible:soft-ring-active" aria-label={t('removeImage')} disabled={state.submitting} onClick={() => runtime.removeImage(image.key)}><IconX className="size-3" /></button></div>)}
              {state.images.length < FEEDBACK_MAX_IMAGES && <button type="button" className={`flex size-20 shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-dashed text-xs text-muted-foreground hover:bg-accent hover:text-foreground soft-ring focus-visible:soft-ring-active disabled:cursor-not-allowed disabled:opacity-50 ${dragActive ? 'border-primary bg-accent/40' : 'border-input'}`} disabled={state.submitting} onClick={() => picker.current?.click()}><IconPhotoPlus className="size-4" aria-hidden="true" /><span>{t('addImage')}</span></button>}
              <input ref={picker} type="file" className="hidden" multiple accept={FEEDBACK_IMAGE_TYPES.join(',')} onChange={event => { runtime.addImages(Array.from(event.target.files ?? [])); event.target.value = '' }} />
            </div>
            {state.imageError ? <FieldError message={t(state.imageError, params)} /> : <p className="text-xs text-muted-foreground/70">{t('imagesHint')}</p>}
          </div>
          <Section title={t('attachmentsLabel')}>
            <p className="flex items-start gap-2.5 text-sm text-muted-foreground"><IconFileText className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{t('logsIncluded')}</p>
            {workspace.hostSessionId !== null && <div className="flex items-start justify-between gap-3">
              <Check checked={state.includeSession} disabled={state.submitting} onChange={includeSession => runtime.edit({ includeSession })}>
                <span className="line-clamp-2 break-words">{sessionTitle ? t('sessionIncludeTitled', { title: sessionTitle }) : t('sessionInclude')}</span>
              </Check>
              <Button variant="link" size="sm" className="h-5 shrink-0 px-0" disabled={state.submitting} onClick={() => runtime.setView('preview')}>{t('sessionPreview')}</Button>
            </div>}
          </Section>
          <Section title={t('contactLabel')}>
            <Check checked={state.emailEnabled} disabled={state.submitting} onChange={emailEnabled => runtime.edit({ emailEnabled })}>{t('contactEmail')}</Check>
            {state.emailEnabled && <div className="space-y-1.5 pl-6.5">
              <Input type="email" className={`h-9 ${state.emailError ? 'border-destructive' : ''}`} value={state.email} onChange={event => runtime.edit({ email: event.target.value })} placeholder={t('contactEmailPlaceholder')} aria-label={t('contactEmailLabel')} aria-invalid={!!state.emailError} aria-describedby={state.emailError ? 'feedback-email-error' : undefined} disabled={state.submitting} />
              <FieldError id="feedback-email-error" message={state.emailError && t(state.emailError)} />
            </div>}
          </Section>
        </div>
        <DialogFooter className="sm:items-center">
          {state.submitError && <p role="alert" className="mr-auto text-xs text-destructive">{t(state.submitError, params)}</p>}
          <Button size="xl" variant="ghost" disabled={state.submitting} onClick={() => runtime.setOpen(false)}>{t('cancel')}</Button>
          <Button size="xl" variant="primary" disabled={!canSubmit} onClick={() => { void runtime.submit() }}>{state.submitting && <IconLoader2 className="animate-spin" />}{t(state.submitting ? 'submitting' : 'submit')}</Button>
        </DialogFooter>
      </>
    }
    return <Dialog open={state.open} onOpenChange={runtime.setOpen}>
      <DialogContent className="max-w-lg max-h-[calc(100dvh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto]" hideClose={state.submitting} onCloseAutoFocus={runtime.restoreFocus}>{body}</DialogContent>
    </Dialog>
  }
}
