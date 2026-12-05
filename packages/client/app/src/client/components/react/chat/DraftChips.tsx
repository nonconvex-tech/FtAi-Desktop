import { useStore } from 'zustand'
import type { Session } from '@/types'
import {
  numberMessageAnnotations,
  fileSelectionReferences,
  otherNonMessageReferences,
} from '@/lib/chat-annotation'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { NO_DRAFT } from '@/stores/react/workspace'
import { useApplication } from '@/composables/react/useApplication'
import { useChipRemovalFocus } from '@/composables/react/useChipRemovalFocus'
import { AttachmentList } from './AttachmentList'
import {
  FileSelectionReferenceChip,
  MessageAnnotationChip,
  ReferencePill,
  ReviewCommentChip,
} from './ReferenceChips'

/** 输入框卡片顶部的草稿附件与引用：芯片依次为审阅评论、对话批注、文件选区、其他引用。 */
export function DraftChips({ session }: { session: Session }) {
  const { composer, workspace, threads } = useApplication()
  // 用键盘移除芯片后焦点交回本会话的输入框
  const chips = useChipRemovalFocus<HTMLDivElement>(() => threads.requestFocus(session.id))
  const projects = useStore(workspace.store, (state) => state.projects)
  const draft = useStore(workspace.drafts.store, (state) => state.drafts.get(session.id) ?? NO_DRAFT)
  const references = draft.draftReferences ?? [],
    annotations = numberMessageAnnotations(references),
    files = fileSelectionReferences(references),
    others = otherNonMessageReferences(references)
  const comments = draft.draftReviewComments ?? []
  const remove = chips.wrap((ids: readonly string[]) => composer.removeReferences(session.id, ids))
  return (
    <>
      <AttachmentList
        className="px-3 pt-3"
        attachments={draft.draftAttachments ?? []}
        onRemove={(id) => composer.removeAttachment(session.id, id)}
      />
      {!!(references.length || comments.length) && (
        <div ref={chips.container} className="flex flex-wrap items-center gap-1.5 px-3 pb-0.5 pt-2.5">
          {!!comments.length && (
            <ReviewCommentChip
              comments={comments}
              cwd={resolveSessionWorkspace(session, [...projects]).cwd ?? undefined}
              sessionId={session.id}
              onRemove={chips.wrap((ids: readonly string[]) => {
                for (const id of ids) composer.removeReviewComment(session.id, id)
              })}
            />
          )}
          {!!annotations.length && (
            <MessageAnnotationChip
              annotations={annotations}
              onRemove={remove}
              onEdit={(id) => composer.editAnnotation(session.id, id)}
            />
          )}
          {!!files.length && <FileSelectionReferenceChip references={files} onRemove={remove} />}
          {others.map((reference) => (
            <ReferencePill key={reference.id} reference={reference} onRemove={(id) => remove([id])} />
          ))}
        </div>
      )}
    </>
  )
}
