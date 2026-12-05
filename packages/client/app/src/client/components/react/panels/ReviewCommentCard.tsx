import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconTrash } from "@tabler/icons-react";
import type { ReviewComment, ReviewCommentSide } from "@/types";
import { reviewCommentEditorKeyAction } from "@/components/app/changes/review-comment-editor";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@ftai/design-system";
import { Button, IconButton } from "@ftai/design-system";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

/**
 * 本地审阅评论卡：源码视图与行内 diff 共用。标题行在两种状态下都显示；
 * 新建态直接进入编辑，已有评论点正文进入编辑。裸 Enter 提交，Cmd/Ctrl+Enter 换行，Shift/Alt+Enter 交给浏览器。
 */
export function ReviewCommentCard({
  comment,
  side,
  startLine,
  endLine,
  creating = false,
  className,
  onCreate,
  onUpdate,
  onDelete,
  onCancel,
}: {
  comment?: ReviewComment;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  creating?: boolean;
  className?: string;
  onCreate?(value: string): void;
  /** 返回 false 表示没有写入（如会话已归档），编辑框保持打开。 */
  onUpdate?(value: string): boolean | void;
  onDelete?(): void;
  onCancel?(): void;
}) {
  const { t } = useCoreMessages(),
    [editing, setEditing] = useState(creating),
    [draft, setDraft] = useState(comment?.comment ?? ""),
    input = useRef<HTMLTextAreaElement>(null),
    caret = useRef<number | null>(null);
  const sideLabel = side === "left" ? "L" : "R",
    targetLabel = t(
      startLine === endLine
        ? "changes.reviewComment.targetSingle"
        : "changes.reviewComment.targetRange",
      { side: sideLabel, start: startLine, end: endLine },
    ),
    // 编辑已有评论时内容没改动不算可提交，避免一次空保存
    canSubmit = !!draft.trim() && (creating || draft !== comment?.comment);
  useEffect(() => {
    if (!editing) setDraft(comment?.comment ?? "");
  }, [comment?.comment, editing]);
  useLayoutEffect(() => {
    // 进入编辑即聚焦并把光标放到末尾；窄栏里 autofocus 的滚动会触发选区清理，只移交焦点
    const element = input.current;
    if (!editing || !element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);
  useLayoutEffect(() => {
    // Cmd/Ctrl+Enter 插入换行后恢复光标，不让它跳到文本末尾
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft]);
  function startEditing() {
    if (creating) return;
    setDraft(comment?.comment ?? "");
    setEditing(true);
  }
  function cancel() {
    setDraft(comment?.comment ?? "");
    if (creating) onCancel?.();
    else setEditing(false);
  }
  function submit() {
    if (!canSubmit) return;
    if (creating) onCreate?.(draft);
    else if (onUpdate?.(draft) !== false) setEditing(false);
  }
  const deleteLabel = t("changes.reviewComment.delete");
  return (
    <div
      data-review-comment={comment?.id ?? "new"}
      className={cn(
        "mx-2 my-1.5 rounded-md border border-border/70 bg-card px-2.5 py-2 font-sans text-foreground [box-shadow:var(--popover-shadow)]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-2xs leading-4 text-muted-foreground">
        <span className="font-medium text-foreground">
          {t("changes.reviewComment.title")}
        </span>
        <span className="min-w-0 truncate">{targetLabel}</span>
      </div>
      {editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <textarea
            ref={input}
            rows={2}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={t("changes.reviewComment.requestChange")}
            aria-label={t("changes.reviewComment.comment")}
            className="soft-ring focus-visible:soft-ring-active mt-1.5 block max-h-28 min-h-12 w-full resize-y rounded-sm border-0 bg-transparent px-1 py-1 text-xs leading-5 text-foreground outline-none placeholder:text-muted-foreground"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                cancel();
                return;
              }
              const action = reviewCommentEditorKeyAction(event.nativeEvent);
              if (!action) return;
              event.preventDefault();
              if (action === "submit") {
                submit();
                return;
              }
              const element = event.currentTarget,
                start = element.selectionStart;
              caret.current = start + 1;
              setDraft(draft.slice(0, start) + "\n" + draft.slice(element.selectionEnd));
            }}
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            {comment && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="mr-auto text-muted-foreground hover:bg-transparent hover:text-destructive"
                    label={deleteLabel}
                    onClick={onDelete}
                    icon={<IconTrash className="size-3" />}
                  />
                </TooltipTrigger>
                <TooltipContent side="top">{deleteLabel}</TooltipContent>
              </Tooltip>
            )}
            <Button
              type="button"
              variant="outline"
              size="md"
              className="h-6 px-2 text-2xs"
              onClick={cancel}
            >
              {t("changes.reviewComment.cancel")}
            </Button>
            <Button
              variant="primary" type="submit"
              size="md"
              className="h-6 px-2 text-2xs"
              disabled={!canSubmit}
            >
              {t(creating ? "changes.reviewComment.comment" : "changes.reviewComment.save")}
            </Button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="soft-ring focus-visible:soft-ring-active group/comment-body mt-1 flex w-full items-start gap-2 rounded-sm px-1 py-0.5 text-left text-xs leading-5"
          aria-label={t("changes.reviewComment.edit")}
          onClick={startEditing}
        >
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
            {comment?.comment}
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                role="button"
                tabIndex={0}
                className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground hover:text-destructive"
                aria-label={deleteLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete?.();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  event.stopPropagation();
                  onDelete?.();
                }}
              >
                <IconTrash className="size-3" />
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">{deleteLabel}</TooltipContent>
          </Tooltip>
        </button>
      )}
    </div>
  );
}
