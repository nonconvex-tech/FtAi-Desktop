import { createStore } from "zustand/vanilla";
import type { ReviewCommentTarget } from "@/lib/review-comment";
import type { ReviewComment } from "@/types";

/** 编辑框里的文字与光标。卡片会随滚动、收起、换范围卸载，重新出现时接着写。 */
export interface CommentMemory {
  text: string;
  /** 出现时要不要拿焦点；卸载时焦点还在里面的，连光标位置一起还原。 */
  focus: boolean | [start: number, end: number];
}

/** 更改面板里正在写、还没提交的一条评论。 */
export interface CommentDraft {
  id: number;
  /** 在哪个对比范围、哪个文件里写的。 */
  range: string;
  path: string;
  /** 开始写时评论的那几行。 */
  target: ReviewCommentTarget;
  /** 开始写时那一侧的全文，文件变了以后据此找回原来的几行；内容太大读不到时为 null。 */
  source: string | null;
  /** 修改已有的评论时是它。 */
  comment?: ReviewComment;
  /** 这一轮是面板自动跟着的最新一轮。 */
  latestTurn?: string;
  /** 打字时只改这里，不通知订阅者。 */
  memory: CommentMemory;
}

export interface CommentDraftState {
  drafts: readonly CommentDraft[];
  /** 动过笔的草稿。打开后什么都没写的不算没写完，不拦着面板更新。 */
  written: ReadonlySet<number>;
}

let nextId = 0;

/** 更改面板没写完的评论，与面板同寿命：换范围、文件更新或收起都不影响。 */
export function createCommentDrafts() {
  const store = createStore<CommentDraftState>(() => ({ drafts: [], written: new Set() }));

  function close(closed: (draft: CommentDraft) => boolean) {
    const { drafts, written } = store.getState(),
      ids = new Set(drafts.filter(closed).map(({ id }) => id));
    if (!ids.size) return;
    store.setState({
      drafts: drafts.filter(({ id }) => !ids.has(id)),
      written: new Set([...written].filter((id) => !ids.has(id))),
    });
  }

  return {
    store,
    /** 已有的评论被发出或删除后，对它的修改也作废。 */
    prune(comments: readonly ReviewComment[]) {
      close(({ comment }) => !!comment && !comments.some(({ id }) => id === comment.id));
    },
    /** 一个对比范围里的草稿。 */
    within(range: string, latestTurn?: string) {
      return {
        store,
        range,
        /** 开始写一条；别处打开后没动过笔的编辑框随之收起。 */
        open(draft: Pick<CommentDraft, "path" | "target" | "source" | "comment">) {
          const { drafts, written } = store.getState();
          store.setState({
            drafts: [
              ...drafts.filter(({ id }) => written.has(id)),
              {
                ...draft,
                id: ++nextId,
                range,
                latestTurn,
                memory: { text: draft.comment?.comment ?? "", focus: true },
              },
            ],
          });
        },
        write({ id, memory }: CommentDraft, text: string) {
          memory.text = text;
          const { written } = store.getState();
          if (!written.has(id)) store.setState({ written: new Set(written).add(id) });
        },
        close({ id }: CommentDraft) {
          close((draft) => draft.id === id);
        },
        /** 这个文件里有没写完的评论。 */
        holds(path: string) {
          const { drafts, written } = store.getState();
          return drafts.some(
            (draft) => draft.range === range && draft.path === path && written.has(draft.id),
          );
        },
      };
    },
  };
}
export type RangeDrafts = ReturnType<ReturnType<typeof createCommentDrafts>["within"]>;
