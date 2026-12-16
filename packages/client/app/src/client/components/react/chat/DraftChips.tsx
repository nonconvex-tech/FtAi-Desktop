import { useStore } from 'zustand'
import type { Session } from '@/types'
import {
  numberMessageAnnotations,
  fileSelectionReferences,
  otherNonMessageReferences,
} from '@/lib/chat-annotation'
import { NO_DRAFT } from '@/stores/react/workspace'
import { useApplication } from '@/composables/react/useApplication'
import { AttachmentList } from './AttachmentList'
import {
  FileSelectionReferenceChip,
  MessageAnnotationChip,
  ReferencePill,
  ReviewCommentChip,
} from './ReferenceChips'

/** 输入框卡片顶部的草稿附件与引用：芯片依次为审阅评论、对话批注、文件选区、其他引用。 */
/** cwd 由输入框按会话工作目录算好后传入，这里不再各自订阅项目列表。 */
export function DraftChips({ session, cwd }: { session: Session; cwd?: string }) {
  const { composer, workspace } = useApplication()
  const draft = useStore(workspace.drafts.store, (state) => state.drafts.get(session.id) ?? NO_DRAFT)
  const references = draft.draftReferences ?? [],
    annotations = numberMessageAnnotations(references),
    files = fileSelectionReferences(references),
    others = otherNonMessageReferences(references)
  const comments = draft.draftReviewComments ?? []
  function remove(ids: readonly string[]) {
    composer.removeReferences(session.id, ids)
  }
  return (
    <>
      <AttachmentList
        className="px-3 pt-3"
        attachments={draft.draftAttachments ?? []}
        onRemove={(id) => composer.removeAttachment(session.id, id)}
      />
      {!!(references.length || comments.length) && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pb-0.5 pt-2.5">
          {!!comments.length && (
            <ReviewCommentChip
              comments={comments}
              cwd={cwd}
              sessionId={session.id}
              onRemove={(ids) => {
                for (const id of ids) composer.removeReviewComment(session.id, id)
              }}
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
