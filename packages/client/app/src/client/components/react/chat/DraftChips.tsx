import { useMemo } from 'react'
import { useStore } from 'zustand'
import type { Session } from '@/types'
import { cn } from '@/lib/utils'
import {
  numberMessageAnnotations,
  fileSelectionReferences,
  otherNonMessageReferences,
} from '@/lib/chat-annotation'
import type { InputDraft } from '@/lib/input-draft'
import type { InputActions } from '@/stores/react/input-actions'
import { NO_DRAFT } from '@/stores/react/workspace'
import { useApplication } from '@/composables/react/useApplication'
import { AttachmentList } from './AttachmentList'
import {
  FileSelectionReferenceChip,
  MessageAnnotationChip,
  ReferencePill,
  ReviewCommentChip,
} from './ReferenceChips'

/** 输入框卡片顶部的草稿附件与引用；cwd 由输入框按会话工作目录算好后传入，这里不再各自订阅项目列表。 */
export function DraftChips({ session, cwd }: { session: Session; cwd?: string }) {
  const { composer, workspace } = useApplication()
  const draft = useStore(workspace.drafts.store, (state) => state.drafts.get(session.id) ?? NO_DRAFT)
  return (
    <>
      <AttachmentList
        className="px-3 pt-3"
        attachments={draft.draftAttachments ?? []}
        onRemove={(id) => composer.removeAttachment(session.id, id)}
      />
      <DraftReferences className="px-3" input={composer} draft={draft} sessionId={session.id} cwd={cwd} />
    </>
  )
}

/** 一份草稿的引用，依次为审阅评论、对话批注、文件选区、其他引用；会话输入框与编辑卡共用。 */
export function DraftReferences({ input, draft, sessionId, cwd, className }: {
  input: InputActions
  draft: InputDraft
  sessionId: string
  cwd?: string
  className?: string
}) {
  const { draftReferences, draftReviewComments: comments = [] } = draft
  const { annotations, files, others } = useMemo(() => {
    const references = draftReferences ?? []
    return {
      annotations: numberMessageAnnotations(references),
      files: fileSelectionReferences(references),
      others: otherNonMessageReferences(references),
    }
  }, [draftReferences])
  if (!draftReferences?.length && !comments.length) return null
  const remove = (ids: readonly string[]) => input.removeReferences(sessionId, ids)
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5 pb-0.5 pt-2.5', className)}>
      {!!comments.length && (
        <ReviewCommentChip
          comments={comments}
          cwd={cwd}
          sessionId={sessionId}
          onRemove={(ids) => input.removeReviewComments(sessionId, ids)}
        />
      )}
      {!!annotations.length && (
        <MessageAnnotationChip
          annotations={annotations}
          onRemove={remove}
          onEdit={(id) => input.editAnnotation(sessionId, id)}
        />
      )}
      {!!files.length && <FileSelectionReferenceChip references={files} onRemove={remove} />}
      {others.map((reference) => (
        <ReferencePill key={reference.id} reference={reference} onRemove={(id) => remove([id])} />
      ))}
    </div>
  )
}
