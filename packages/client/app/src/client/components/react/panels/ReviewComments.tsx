import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconTrash } from "@tabler/icons-react";
import type { ReviewComment } from "@/types";
import type { ReviewCommentTarget } from "@/lib/review-comment";
import { reviewCommentEditorKeyAction } from "@/components/app/changes/review-comment-editor";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { Button } from "../ui/Button";
import { Textarea } from "../ui/Textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

/** 已有的行内评论，文件与更改面板共用：点正文修改，写回所在会话的草稿。 */
export function SavedComment({ ownerId, comment }: { ownerId: string; comment: ReviewComment }) {
  const { composer } = useApplication(),
    { t } = useCoreMessages(),
    [editing, setEditing] = useState(false),
    remove = (className?: string) => (
      <DeleteButton
        className={className}
        onClick={() => composer.removeReviewComment(ownerId, comment.id)}
      />
    );
  return (
    <CommentCard id={comment.id} target={comment}>
      {editing ? (
        <CommentEditor
          ownerId={ownerId}
          initial={comment.comment}
          submitLabel={t("changes.reviewComment.save")}
          extra={remove("mr-auto")}
          onSubmit={(text) => !!composer.editReviewComment(ownerId, comment.id, text)}
          onClose={() => setEditing(false)}
        />
      ) : (
        <div className="mt-1 flex items-start gap-2">
          <button
            type="button"
            className="focus-ring min-w-0 flex-1 rounded-sm px-1 py-0.5 text-left text-xs leading-5"
            aria-label={t("changes.reviewComment.edit")}
            onClick={() => setEditing(true)}
          >
            <span className="whitespace-pre-wrap break-words">{comment.comment}</span>
          </button>
          {remove()}
        </div>
      )}
    </CommentCard>
  );
}

/** 给 `target` 新写一条评论；写好或取消后调用 onClose。 */
export function NewComment({
  ownerId,
  target,
  onClose,
}: {
  ownerId: string;
  target: ReviewCommentTarget;
  onClose(): void;
}) {
  const { composer } = useApplication(),
    { t } = useCoreMessages();
  return (
    <CommentCard id="new" target={target}>
      <CommentEditor
        ownerId={ownerId}
        initial=""
        submitLabel={t("changes.reviewComment.comment")}
        onSubmit={(comment) => !!composer.addReviewComment(ownerId, { ...target, comment })}
        onClose={onClose}
      />
    </CommentCard>
  );
}

function CommentCard({
  id,
  target: { side, startLine, endLine },
  children,
}: {
  id: string;
  target: Pick<ReviewCommentTarget, "side" | "startLine" | "endLine">;
  children: ReactNode;
}) {
  const { t } = useCoreMessages();
  return (
    <div
      data-review-comment={id}
      className="mx-2 my-1.5 rounded-md border border-border/70 bg-card px-2.5 py-2 font-sans text-foreground [box-shadow:var(--popover-shadow)]"
      // 卡片夹在代码行之间，右键不该弹出代码的菜单
      onContextMenu={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground">
        <span className="font-medium text-foreground">{t("changes.reviewComment.title")}</span>
        <span className="min-w-0 truncate">
          {t(
            startLine === endLine
              ? "changes.reviewComment.targetSingle"
              : "changes.reviewComment.targetRange",
            { side: side === "left" ? "L" : "R", start: startLine, end: endLine },
          )}
        </span>
      </div>
      {children}
    </div>
  );
}

/** 评论的编辑框：裸 Enter 提交，Cmd/Ctrl+Enter 换行，Esc 取消。没能写入（如会话已归档）时留着，不丢用户写的字。 */
function CommentEditor({
  ownerId,
  initial,
  submitLabel,
  extra,
  onSubmit,
  onClose,
}: {
  ownerId: string;
  initial: string;
  submitLabel: string;
  extra?: ReactNode;
  onSubmit(text: string): boolean;
  onClose(): void;
}) {
  const workbench = useApplication().workbench!,
    { t } = useCoreMessages(),
    [draft, setDraft] = useState(initial),
    input = useRef<HTMLTextAreaElement>(null),
    canSubmit = !!draft.trim() && draft !== initial;
  // 写到一半时切去别的会话，所在的面板要保留，回来接着写
  useEffect(() => workbench.markReviewEditing(ownerId), [workbench, ownerId]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const element = input.current;
      // 窄栏里聚焦带来的滚动会触发选区清理，只移交焦点
      element?.focus({ preventScroll: true });
      element?.setSelectionRange(element.value.length, element.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  function submit() {
    if (canSubmit && onSubmit(draft)) onClose();
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Textarea
        ref={input}
        rows={2}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={t("changes.reviewComment.requestChange")}
        aria-label={t("changes.reviewComment.comment")}
        className="mt-1.5 max-h-28 min-h-12 resize-y"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          const action = reviewCommentEditorKeyAction(event.nativeEvent);
          if (!action) return;
          event.preventDefault();
          if (action === "submit") return submit();
          // 由浏览器在选区处插入换行并保持光标，再同步草稿
          const element = event.currentTarget;
          element.setRangeText("\n", element.selectionStart, element.selectionEnd, "end");
          setDraft(element.value);
        }}
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        {extra}
        <Button type="button" variant="outline" size="xs" onClick={onClose}>
          {t("changes.reviewComment.cancel")}
        </Button>
        <Button type="submit" size="xs" disabled={!canSubmit}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function DeleteButton({ className, onClick }: { className?: string; onClick(): void }) {
  const label = useCoreMessages().t("changes.reviewComment.delete");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={className}
          aria-label={label}
          onClick={onClick}
        >
          <IconTrash />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
