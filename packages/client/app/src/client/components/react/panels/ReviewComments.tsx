import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconTrash } from "@tabler/icons-react";
import type { ReviewComment } from "@/types";
import type { ReviewCommentTarget } from "@/lib/review-comment";
import type { CommentMemory } from "@/stores/react/comment-drafts";
import { reviewCommentEditorKeyAction } from "@/components/app/changes/review-comment-editor";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { Button } from "../ui/Button";
import { Textarea } from "../ui/Textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

/** 已有的行内评论，文件与更改面板共用：点正文修改。 */
export function SavedComment({
  ownerId,
  comment,
  onEdit,
}: {
  ownerId: string;
  comment: ReviewComment;
  onEdit(): void;
}) {
  const { t } = useCoreMessages();
  return (
    <CommentCard id={comment.id} target={comment}>
      <div className="mt-1 flex items-start gap-2">
        <button
          type="button"
          className="focus-ring min-w-0 flex-1 rounded-sm px-1 py-0.5 text-left text-xs leading-5"
          aria-label={t("changes.reviewComment.edit")}
          onClick={onEdit}
        >
          <span className="whitespace-pre-wrap break-words">{comment.comment}</span>
        </button>
        <DeleteButton ownerId={ownerId} comment={comment} />
      </div>
    </CommentCard>
  );
}

/** 点开就地修改的评论。卡片一直挂着、不会丢字的地方（文件面板）用它。 */
export function EditableComment(props: { ownerId: string; comment: ReviewComment }) {
  const [editing, setEditing] = useState(false);
  return editing ? (
    <CommentForm {...props} target={props.comment} onClose={() => setEditing(false)} />
  ) : (
    <SavedComment {...props} onEdit={() => setEditing(true)} />
  );
}

/** 正在写的评论：给 `target` 新写一条，或修改已有的 `comment`；写好或取消后调用 onClose。 */
export function CommentForm({
  ownerId,
  target,
  comment,
  codeChanged,
  onClose,
  ...editor
}: {
  ownerId: string;
  target: ReviewCommentTarget;
  comment?: ReviewComment;
  /** 开始写之后，评论的这几行代码又被改了。 */
  codeChanged?: boolean;
  /** 卡片会中途卸载时传入，再出现时接着写。 */
  memory?: CommentMemory;
  onWrite?(text: string): void;
  onClose(): void;
}) {
  const { composer } = useApplication(),
    { t } = useCoreMessages();
  return (
    <CommentCard id={comment?.id ?? "new"} target={target}>
      {codeChanged && (
        <p className="mt-1 text-xs text-warning">{t("changes.reviewComment.codeChanged")}</p>
      )}
      <CommentEditor
        ownerId={ownerId}
        initial={comment?.comment ?? ""}
        submitLabel={t(`changes.reviewComment.${comment ? "save" : "comment"}`)}
        extra={comment && <DeleteButton className="mr-auto" ownerId={ownerId} comment={comment} />}
        onSubmit={(text) =>
          !!(comment
            ? composer.editReviewComment(ownerId, comment.id, text)
            : composer.addReviewComment(ownerId, { ...target, comment: text }))
        }
        onClose={onClose}
        {...editor}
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
  memory,
  onWrite,
  onSubmit,
  onClose,
}: {
  ownerId: string;
  initial: string;
  submitLabel: string;
  extra?: ReactNode;
  memory?: CommentMemory;
  onWrite?(text: string): void;
  onSubmit(text: string): boolean;
  onClose(): void;
}) {
  const workbench = useApplication().workbench!,
    { t } = useCoreMessages(),
    [draft, setText] = useState(memory?.text ?? initial),
    input = useRef<HTMLTextAreaElement>(null),
    canSubmit = !!draft.trim() && draft !== initial;
  // 写到一半时切去别的会话，所在的面板要保留，回来接着写
  useEffect(() => workbench.markReviewEditing(ownerId), [workbench, ownerId]);
  useLayoutEffect(() => {
    const element = input.current!,
      focus = (start: number, end: number) => {
        // 窄栏里聚焦带来的滚动会触发选区清理，只移交焦点
        element.focus({ preventScroll: true });
        element.setSelectionRange(start, end);
        if (memory) memory.focus = false;
      };
    let frame = 0;
    if (Array.isArray(memory?.focus)) focus(...memory.focus);
    else if (memory?.focus !== false)
      // 从右键菜单打开时，菜单关闭会把焦点拿回去，晚一帧再聚焦
      frame = requestAnimationFrame(() => {
        focus(element.value.length, element.value.length);
        // 拖选到列表边缘松开时，卡片在屏幕外
        if (memory) element.closest("[data-review-comment]")!.scrollIntoView({ block: "nearest" });
      });
    return () => {
      cancelAnimationFrame(frame);
      if (memory && document.activeElement === element)
        memory.focus = [element.selectionStart, element.selectionEnd];
    };
  }, [memory]);
  function setDraft(text: string) {
    setText(text);
    onWrite?.(text);
  }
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

function DeleteButton({
  ownerId,
  comment,
  className,
}: {
  ownerId: string;
  comment: ReviewComment;
  className?: string;
}) {
  const { composer } = useApplication(),
    label = useCoreMessages().t("changes.reviewComment.delete");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={className}
          aria-label={label}
          onClick={() => composer.removeReviewComments(ownerId, [comment.id])}
        >
          <IconTrash />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
